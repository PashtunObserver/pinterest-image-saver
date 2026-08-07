/**
 * Minimal Pinterest OAuth token-exchange proxy (Cloudflare Worker).
 *
 * WHY THIS EXISTS
 * Pinterest's /v5/oauth/token endpoint authenticates the calling app with
 * HTTP Basic auth built from client_id:client_secret. A Chrome extension's
 * code is fully readable by anyone who installs it, so it cannot safely hold
 * a client secret. This tiny, stateless proxy holds the secret instead (as a
 * Worker Secret, never committed to source) and does nothing except:
 *   1. Exchange an authorization code for an access/refresh token, or
 *   2. Exchange a refresh token for a new access token.
 * It never sees or stores the user's Pinterest password, and it never touches
 * anything other than Pinterest's official /v5/oauth/token endpoint.
 *
 * DEPLOY (see README.md for the full walkthrough):
 *   1. npm install -g wrangler
 *   2. wrangler init pinterest-image-saver-proxy   (or reuse this file)
 *   3. wrangler secret put PINTEREST_CLIENT_ID
 *      wrangler secret put PINTEREST_CLIENT_SECRET
 *   4. Edit ALLOWED_ORIGIN below to your extension's chrome-extension:// origin.
 *   5. wrangler deploy
 *   6. Paste the resulting *.workers.dev URL into the extension's Options page.
 */

const TOKEN_URL = "https://api.pinterest.com/v5/oauth/token";

// Restrict which extension is allowed to call this proxy. Set this to
// "chrome-extension://<your-extension-id>" after loading the unpacked
// extension once (the ID is shown on chrome://extensions).
const ALLOWED_ORIGIN = "chrome-extension://REPLACE_WITH_YOUR_EXTENSION_ID";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(request) });
    }

    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405, request);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: "invalid_json" }, 400, request);
    }

    const { grant_type: grantType } = payload;
    const params = new URLSearchParams();

    if (grantType === "authorization_code") {
      if (!payload.code || !payload.redirect_uri) {
        return json({ error: "missing_code_or_redirect_uri" }, 400, request);
      }
      params.set("grant_type", "authorization_code");
      params.set("code", payload.code);
      params.set("redirect_uri", payload.redirect_uri);
    } else if (grantType === "refresh_token") {
      if (!payload.refresh_token) {
        return json({ error: "missing_refresh_token" }, 400, request);
      }
      params.set("grant_type", "refresh_token");
      params.set("refresh_token", payload.refresh_token);
    } else {
      return json({ error: "unsupported_grant_type" }, 400, request);
    }

    const basicAuth = btoa(`${env.PINTEREST_CLIENT_ID}:${env.PINTEREST_CLIENT_SECRET}`);

    const pinterestRes = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });

    const data = await pinterestRes.json().catch(() => ({}));
    return json(data, pinterestRes.status, request);
  },
};

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allow = origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(data, status, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}
