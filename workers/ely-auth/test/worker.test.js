import assert from "node:assert/strict";
import test from "node:test";

import worker, { ElyOAuthSessions } from "../src/index.js";

class MemoryStorage {
  values = new Map();

  async get(key) {
    return this.values.get(key);
  }

  async put(key, value) {
    this.values.set(key, value);
  }

  async delete(key) {
    return this.values.delete(key);
  }

  async transaction(callback) {
    return callback(this);
  }

  async setAlarm(timestamp) {
    this.alarm = timestamp;
  }

  async deleteAlarm() {
    delete this.alarm;
  }
}

function createSession() {
  const storage = new MemoryStorage();
  const context = {
    storage,
  };
  return { session: new ElyOAuthSessions(context), storage };
}

async function post(session, path, body) {
  return session.fetch(new Request(`https://session.internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function s256(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

test("OAuth state is consumed once and expires", async () => {
  const { session, storage } = createSession();
  const challenge = "A".repeat(43);
  await post(session, "/state", { challenge, expiresAt: Date.now() + 10000 });

  const first = await post(session, "/consume-state", {});
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { challenge });
  assert.equal((await post(session, "/consume-state", {})).status, 404);

  await storage.put("record", { kind: "state", challenge, expiresAt: Date.now() - 1 });
  assert.equal((await post(session, "/consume-state", {})).status, 404);
});

test("handoff ticket requires the PKCE verifier and can only be redeemed once", async () => {
  const { session } = createSession();
  const verifier = "v".repeat(64);
  const result = { access_token: "ely-access-token", profile: { id: "a".repeat(32), name: "Player123" } };
  await post(session, "/ticket", {
    challenge: await s256(verifier),
    expiresAt: Date.now() + 10000,
    result,
  });

  assert.equal((await post(session, "/redeem-ticket", { verifier: "x".repeat(64) })).status, 404);
  const redeemed = await post(session, "/redeem-ticket", { verifier });
  assert.equal(redeemed.status, 200);
  assert.deepEqual(await redeemed.json(), result);
  assert.equal((await post(session, "/redeem-ticket", { verifier })).status, 404);
});

test("authorization cannot start without the server-side client secret", async () => {
  const response = await worker.fetch(
    new Request("https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely/start?code_challenge=" + "A".repeat(43)),
    {},
  );
  assert.equal(response.status, 503);
});

test("authorization code exchange returns tokens only through a PKCE-bound handoff", async () => {
  const sessions = new Map();
  const env = {
    ELY_CLIENT_SECRET: "server-only-test-secret",
    ELY_OAUTH_SESSIONS: {
      idFromName: (name) => name,
      get: (name) => {
        if (!sessions.has(name)) {
          const storage = new MemoryStorage();
          sessions.set(name, new ElyOAuthSessions({ storage }));
        }
        const session = sessions.get(name);
        return { fetch: (url, init) => session.fetch(new Request(url, init)) };
      },
    },
  };
  const verifier = "p".repeat(64);
  const challenge = await s256(verifier);
  const start = await worker.fetch(
    new Request(`https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely/start?code_challenge=${challenge}`),
    env,
  );
  assert.equal(start.status, 302);
  const authorizeUrl = new URL(start.headers.get("location"));
  assert.equal(authorizeUrl.origin + authorizeUrl.pathname, "https://account.ely.by/oauth2/v1");
  assert.equal(authorizeUrl.searchParams.get("client_id"), "droid-launcher");
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), "https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely");
  const state = authorizeUrl.searchParams.get("state");
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.href === "https://account.ely.by/api/oauth2/v1/token") {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("client_secret"), env.ELY_CLIENT_SECRET);
      assert.equal(body.get("code"), "one-time-code");
      return Response.json({ access_token: "ely-access-token", refresh_token: "ely-refresh-token", expires_in: 3600 });
    }
    if (url.href === "https://account.ely.by/api/mojang/services/minecraft/profile") {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer ely-access-token");
      return Response.json({ id: "0123456789abcdef0123456789abcdef", name: "Player123" });
    }
    throw new Error("Unexpected upstream URL");
  };

  try {
    const callback = await worker.fetch(
      new Request(`https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely?code=one-time-code&state=${state}`),
      env,
    );
    assert.equal(callback.status, 302);
    const appCallback = new URL(callback.headers.get("location"));
    assert.equal(appCallback.protocol, "droidbridge:");
    assert.equal(appCallback.searchParams.has("access_token"), false);
    assert.equal(appCallback.searchParams.has("refresh_token"), false);

    const ticket = appCallback.searchParams.get("ticket");
    const redeemed = await worker.fetch(
      new Request("https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket, verifier }),
      }),
      env,
    );
    assert.equal(redeemed.status, 200);
    assert.deepEqual(await redeemed.json(), {
      access_token: "ely-access-token",
      refresh_token: "ely-refresh-token",
      expires_in: 3600,
      profile: { id: "0123456789abcdef0123456789abcdef", name: "Player123" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refresh exchanges the Ely.by refresh token server-side and verifies the returned profile", async () => {
  const env = { ELY_CLIENT_SECRET: "server-only-test-secret" };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.href === "https://account.ely.by/api/oauth2/v1/token") {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("client_id"), "droid-launcher");
      assert.equal(body.get("client_secret"), env.ELY_CLIENT_SECRET);
      assert.equal(body.get("refresh_token"), "saved-refresh-token");
      return Response.json({
        access_token: "refreshed-access-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 3600,
      });
    }
    if (url.href === "https://account.ely.by/api/mojang/services/minecraft/profile") {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer refreshed-access-token");
      return Response.json({ id: "0123456789abcdef0123456789abcdef", name: "Player123" });
    }
    throw new Error("Unexpected upstream URL");
  };

  try {
    const response = await worker.fetch(new Request(
      "https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: "saved-refresh-token" }),
      },
    ), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      access_token: "refreshed-access-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
      profile: { id: "0123456789abcdef0123456789abcdef", name: "Player123" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refresh rejects malformed requests without contacting Ely.by", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upstream must not be called for malformed requests");
  };
  try {
    const response = await worker.fetch(new Request(
      "https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: "" }),
      },
    ), { ELY_CLIENT_SECRET: "server-only-test-secret" });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_request" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
