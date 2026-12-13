const CLIENT_ID = "droid-launcher";
const WORKER_ORIGIN = "https://droid-ely-auth.ovrr19830.workers.dev";
const CALLBACK_URI = `${WORKER_ORIGIN}/oauth/ely`;
const AUTHORIZE_URL = "https://account.ely.by/oauth2/v1";
const TOKEN_URL = "https://account.ely.by/api/oauth2/v1/token";
const PROFILE_URL = "https://account.ely.by/api/mojang/services/minecraft/profile";
const REDIRECT_URI = "droidbridge://ely-auth/callback";
const SCOPE = "account_info offline_access minecraft_server_session";
const SESSION_TTL_SECONDS = 300;

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

const redirectResponse = (location) =>
  new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "pragma": "no-cache",
      "referrer-policy": "no-referrer",
    },
  });

const pageResponse = (message, status = 400) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Ely.by sign-in</title><p>${message}</p>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    },
  );

function randomToken(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function validMinecraftProfile(profile) {
  return profile
    && typeof profile.id === "string"
    && /^[0-9a-f]{32}$/i.test(profile.id)
    && typeof profile.name === "string"
    && /^[A-Za-z0-9_]{3,16}$/.test(profile.name);
}

async function fetchMinecraftProfile(accessToken) {
  const response = await fetch(PROFILE_URL, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return null;
  const profile = await response.json();
  return validMinecraftProfile(profile) ? { id: profile.id, name: profile.name } : null;
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

async function sessionRequest(env, id, path, body) {
  const stub = env.ELY_OAUTH_SESSIONS.get(env.ELY_OAUTH_SESSIONS.idFromName(id));
  return stub.fetch(`https://session.internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function beginAuthorization(request, env) {
  if (!env.ELY_CLIENT_SECRET) return pageResponse("Ely.by sign-in is not configured.", 503);

  const challenge = new URL(request.url).searchParams.get("code_challenge") || "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return pageResponse("Invalid sign-in request.");
  }

  const state = randomToken();
  const stored = await sessionRequest(env, state, "/state", {
    challenge,
    expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000,
  });
  if (!stored.ok) return pageResponse("Could not start Ely.by sign-in.", 503);

  const authorize = new URL(AUTHORIZE_URL);
  authorize.searchParams.set("client_id", CLIENT_ID);
  authorize.searchParams.set("redirect_uri", CALLBACK_URI);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", SCOPE);
  authorize.searchParams.set("state", state);
  return redirectResponse(authorize.toString());
}

async function completeAuthorization(request, env) {
  const query = new URL(request.url).searchParams;
  const state = query.get("state") || "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return pageResponse("Invalid or expired sign-in state.");
  }

  const consumed = await sessionRequest(env, state, "/consume-state", {});
  if (!consumed.ok) return pageResponse("Invalid or expired sign-in state.");
  const session = await consumed.json();
  if (query.has("error")) return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);

  const code = query.get("code") || "";
  if (!code || code.length > 2048) {
    return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);
  }

  try {
    const tokenResponse = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        client_secret: env.ELY_CLIENT_SECRET,
        redirect_uri: CALLBACK_URI,
        code,
      }),
    });
    if (!tokenResponse.ok) return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);
    const token = await tokenResponse.json();
    if (typeof token.access_token !== "string" || token.access_token.length < 8) {
      return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);
    }

    const profile = await fetchMinecraftProfile(token.access_token);
    if (!profile) {
      return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);
    }

    const ticket = randomToken();
    const stored = await sessionRequest(env, ticket, "/ticket", {
      challenge: session.challenge,
      expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000,
      result: {
        access_token: token.access_token,
        refresh_token: typeof token.refresh_token === "string" ? token.refresh_token : "",
        expires_in: Number.isFinite(Number(token.expires_in)) ? Number(token.expires_in) : 0,
        profile,
      },
    });
    if (!stored.ok) return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);

    return redirectResponse(`${REDIRECT_URI}?ticket=${encodeURIComponent(ticket)}`);
  } catch {
    return redirectResponse(`${REDIRECT_URI}?error=authorization_failed`);
  }
}

async function refreshAuthorization(request, env) {
  if (!env.ELY_CLIENT_SECRET) return jsonResponse({ error: "not_configured" }, 503);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return jsonResponse({ error: "invalid_request" }, 415);
  }
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 4096) return jsonResponse({ error: "invalid_request" }, 413);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
  if (!refreshToken || refreshToken.length > 2048) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  try {
    const tokenResponse = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: CLIENT_ID,
        client_secret: env.ELY_CLIENT_SECRET,
        refresh_token: refreshToken,
      }),
    });
    if (!tokenResponse.ok) return jsonResponse({ error: "refresh_rejected" }, 401);
    const token = await tokenResponse.json();
    if (typeof token.access_token !== "string" || token.access_token.length < 8) {
      return jsonResponse({ error: "invalid_provider_response" }, 502);
    }

    const profile = await fetchMinecraftProfile(token.access_token);
    if (!profile) return jsonResponse({ error: "profile_unavailable" }, 401);
    return jsonResponse({
      access_token: token.access_token,
      refresh_token: typeof token.refresh_token === "string" ? token.refresh_token : "",
      expires_in: Number.isFinite(Number(token.expires_in)) ? Number(token.expires_in) : 0,
      profile,
    });
  } catch {
    return jsonResponse({ error: "refresh_failed" }, 502);
  }
}

async function redeemTicket(request, env) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return jsonResponse({ error: "invalid_request" }, 415);
  }
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 4096) return jsonResponse({ error: "invalid_request" }, 413);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const ticket = typeof payload.ticket === "string" ? payload.ticket : "";
  const verifier = typeof payload.verifier === "string" ? payload.verifier : "";
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
  ) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  const redeemed = await sessionRequest(env, ticket, "/redeem-ticket", { verifier });
  if (!redeemed.ok) return jsonResponse({ error: "invalid_or_expired_ticket" }, 400);
  return jsonResponse(await redeemed.json());
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/oauth/ely/start" && request.method === "GET") {
      return beginAuthorization(request, env);
    }
    if (url.pathname === "/oauth/ely" && request.method === "GET") {
      return completeAuthorization(request, env);
    }
    if (url.pathname === "/oauth/ely/redeem" && request.method === "POST") {
      return redeemTicket(request, env);
    }
    if (url.pathname === "/oauth/ely/refresh" && request.method === "POST") {
      return refreshAuthorization(request, env);
    }
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  },
};

export class ElyOAuthSessions {
  constructor(ctx) {
    this.ctx = ctx;
    this.storage = ctx.storage;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const payload = await request.json();

    if (path === "/state") {
      await this.storage.put("record", {
        kind: "state",
        challenge: payload.challenge,
        expiresAt: payload.expiresAt,
      });
      await this.storage.setAlarm(payload.expiresAt);
      return new Response(null, { status: 204 });
    }

    if (path === "/consume-state") {
      const record = await this.storage.transaction(async (transaction) => {
        const current = await transaction.get("record");
        if (!current || current.kind !== "state" || current.expiresAt <= Date.now()) {
          await transaction.delete("record");
          return null;
        }
        await transaction.delete("record");
        return current;
      });
      if (!record) return new Response(null, { status: 404 });
      await this.storage.deleteAlarm();
      return jsonResponse({ challenge: record.challenge });
    }

    if (path === "/ticket") {
      await this.storage.put("record", {
        kind: "ticket",
        challenge: payload.challenge,
        result: payload.result,
        expiresAt: payload.expiresAt,
      });
      await this.storage.setAlarm(payload.expiresAt);
      return new Response(null, { status: 204 });
    }

    if (path === "/redeem-ticket") {
      const verifierChallenge = await sha256Base64Url(payload.verifier);
      const result = await this.storage.transaction(async (transaction) => {
        const record = await transaction.get("record");
        if (!record || record.kind !== "ticket" || record.expiresAt <= Date.now()) {
          await transaction.delete("record");
          return null;
        }
        if (verifierChallenge !== record.challenge) return null;
        await transaction.delete("record");
        return record.result;
      });
      if (!result) return new Response(null, { status: 404 });
      await this.storage.deleteAlarm();
      return jsonResponse(result);
    }

    return new Response(null, { status: 404 });
  }

  async alarm() {
    await this.storage.delete("record");
  }
}
