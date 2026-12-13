# Ely.by OAuth Worker

The Worker performs Ely.by's authorization-code exchange and profile lookup. The app receives the OAuth tokens only by redeeming a short-lived, single-use ticket with its PKCE verifier. The Ely.by client secret is never sent to Android.

## Ely.by client secret

Open the OAuth application registered with Ely.by for client ID `droid-launcher`. Find its **Client secret** in the application's credentials/settings. If Ely.by only showed the secret when the application was created, reset/regenerate it there and store the new value directly in Cloudflare; do not put it in this repository, `local.properties`, app resources, or a terminal command line.

## Deploy

1. Install Wrangler and authenticate to the Cloudflare account that owns `ovrr19830.workers.dev`.
2. From `workers/ely-auth`, set the secret interactively:

   ```sh
   npx wrangler secret put ELY_CLIENT_SECRET
   ```

   Paste the secret at Wrangler's hidden prompt. This code intentionally has no production fallback secret and returns 503 when it has not been configured.
3. Deploy the Worker and its Durable Object migration:

   ```sh
   npx wrangler deploy
   ```

4. In the Ely.by OAuth app, ensure its redirect URI is exactly:

   ```text
   https://droid-ely-auth.ovrr19830.workers.dev/oauth/ely
   ```

5. Build/install the Android app containing this change. Its public callback scheme is `droidbridge://ely-auth/callback`; it is not the Ely.by registered redirect URI.

Run the dependency-free Worker tests with `npm test` from this directory.

## Endpoints

- `GET /oauth/ely/start?code_challenge=...` starts OAuth; `state` is generated and stored server-side.
- `GET /oauth/ely` validates and consumes state, exchanges the code on the Worker, and stores the result briefly in a Durable Object.
- `POST /oauth/ely/redeem` accepts `{ "ticket": "...", "verifier": "..." }`; matching PKCE proof redeems the ticket once.
- `POST /oauth/ely/refresh` accepts the saved refresh token over HTTPS, refreshes it with Ely.by using the server-side client secret, and verifies the returned Minecraft profile before sending updated tokens to the app.

The Worker requests `account_info offline_access minecraft_server_session` and verifies the returned Minecraft profile before creating a ticket or returning refreshed tokens. OAuth state and handoff tickets expire after five minutes. Tokens are not put in redirects or URLs.

The only storage binding required is `ELY_OAUTH_SESSIONS`, the SQLite-backed Durable Object declared in `wrangler.toml`. It keeps each one-time state/ticket in its own object and expires records with alarms. No KV namespace is used or required.

## Secret rotation

To rotate credentials, reset the Ely.by OAuth app secret, then run `npx wrangler secret put ELY_CLIENT_SECRET` again and paste the new value. The Worker does not log the secret, authorization code, token response, or access token.
