// pinterest/auth.js
//
// Implements Pinterest's official Authorization Code OAuth 2.0 flow using
// chrome.identity.launchWebAuthFlow. No cookies, sessions, or credentials are
// ever read from pinterest.com — the user explicitly authorizes the app on
// Pinterest's own hosted consent screen.
//
// IMPORTANT ARCHITECTURAL NOTE (read this before wiring up a client_id):
// Pinterest's /v5/oauth/token endpoint authenticates the app with HTTP Basic
// auth using client_id + client_secret (see developers.pinterest.com). Pinterest
// does not currently document a PKCE / public-client flow that lets a pure
// browser-side app (like a Chrome extension) exchange the authorization code
// for a token *without* a client secret. Shipping the client secret inside the
// extension bundle would expose it to anyone who unpacks the .crx, which is a
// real security risk (Pinterest explicitly asks you to reset the secret if it
// leaks). Because of that, the closest compliant, secure solution is to run a
// tiny token-exchange proxy you control (a few lines on Cloudflare Workers /
// a Node function are provided in /proxy) that holds the client secret server
// side and exchanges the code (and later refreshes tokens) on the extension's
// behalf. This file talks to *that* proxy, never to a hardcoded secret.
//
// See README.md "Pinterest developer application setup" for full details.

const AUTHORIZE_URL = "https://www.pinterest.com/oauth/";
const SCOPES = ["boards:read", "pins:read", "pins:write", "user_accounts:read"];

const STORAGE_KEYS = {
  tokens: "pis_pinterest_tokens", // { accessToken, refreshToken, expiresAt }
  config: "pis_pinterest_config", // { clientId, proxyUrl }
};

export async function getAuthConfig() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.config);
  return stored[STORAGE_KEYS.config] || { clientId: "", proxyUrl: "" };
}

export async function setAuthConfig(config) {
  await chrome.storage.local.set({ [STORAGE_KEYS.config]: config });
}

export async function getTokens() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.tokens);
  return stored[STORAGE_KEYS.tokens] || null;
}

async function setTokens(tokens) {
  await chrome.storage.local.set({ [STORAGE_KEYS.tokens]: tokens });
}

export async function clearTokens() {
  await chrome.storage.local.remove(STORAGE_KEYS.tokens);
}

export function getRedirectUrl() {
  // Resolves to https://<extension-id>.chromiumapp.org/ — this exact URL must
  // be registered as a redirect URI in the Pinterest app's developer settings.
  return chrome.identity.getRedirectURL();
}

function randomState() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Runs the full interactive OAuth flow:
 * 1. Opens Pinterest's consent screen via chrome.identity.launchWebAuthFlow.
 * 2. Captures the returned authorization code.
 * 3. Sends the code to the user-deployed proxy to exchange it for tokens
 *    (the proxy is the only place the client secret ever lives).
 */
export async function connectPinterest() {
  const { clientId, proxyUrl } = await getAuthConfig();
  if (!clientId) {
    throw new Error(
      "Missing Pinterest Client ID. Open the extension's Options page and enter the Client ID from your Pinterest developer app."
    );
  }
  if (!proxyUrl) {
    throw new Error(
      "Missing token-exchange proxy URL. See Options page and README.md for how to deploy the small proxy that performs the OAuth token exchange."
    );
  }

  const redirectUri = getRedirectUrl();
  const state = randomState();

  const authUrl = new URL(AUTHORIZE_URL);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", SCOPES.join(","));
  authUrl.searchParams.set("state", state);

  const responseUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl.href,
    interactive: true,
  });

  if (!responseUrl) {
    throw new Error("Pinterest authorization was cancelled or did not complete.");
  }

  const parsed = new URL(responseUrl);
  const returnedState = parsed.searchParams.get("state");
  const code = parsed.searchParams.get("code");
  const errorParam = parsed.searchParams.get("error");

  if (errorParam) {
    throw new Error(`Pinterest denied authorization: ${errorParam}`);
  }
  if (returnedState !== state) {
    throw new Error("OAuth state mismatch — possible CSRF attempt, aborting.");
  }
  if (!code) {
    throw new Error("Pinterest did not return an authorization code.");
  }

  const tokens = await exchangeCodeForToken(proxyUrl, code, redirectUri);
  await setTokens(tokens);
  return tokens;
}

async function exchangeCodeForToken(proxyUrl, code, redirectUri) {
  const res = await fetch(proxyUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Token exchange failed (${res.status}): ${text || res.statusText}`);
  }
  const data = await res.json();
  return normalizeTokenResponse(data);
}

async function refreshWithProxy(proxyUrl, refreshToken) {
  const res = await fetch(proxyUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Token refresh failed (${res.status}): ${text || res.statusText}`);
  }
  const data = await res.json();
  return normalizeTokenResponse(data, refreshToken);
}

function normalizeTokenResponse(data, fallbackRefreshToken) {
  const expiresInSec = data.expires_in || 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || fallbackRefreshToken || null,
    expiresAt: Date.now() + expiresInSec * 1000,
    scope: data.scope || SCOPES.join(","),
  };
}

/** Returns a valid access token, refreshing it first if it has expired or is about to. */
export async function getValidAccessToken() {
  const tokens = await getTokens();
  if (!tokens) {
    throw new AuthRequiredError("Pinterest authentication required.");
  }

  const expiringSoon = tokens.expiresAt - Date.now() < 60_000;
  if (!expiringSoon) return tokens.accessToken;

  if (!tokens.refreshToken) {
    await clearTokens();
    throw new AuthRequiredError("Pinterest authentication expired.");
  }

  const { proxyUrl } = await getAuthConfig();
  if (!proxyUrl) {
    throw new AuthRequiredError("Pinterest authentication expired and no proxy is configured to refresh it.");
  }

  try {
    const refreshed = await refreshWithProxy(proxyUrl, tokens.refreshToken);
    await setTokens(refreshed);
    return refreshed.accessToken;
  } catch (err) {
    await clearTokens();
    throw new AuthRequiredError("Pinterest authentication expired. Please reconnect.");
  }
}

export async function disconnectPinterest() {
  await clearTokens();
}

export class AuthRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthRequiredError";
    this.code = "AUTH_REQUIRED";
  }
}
