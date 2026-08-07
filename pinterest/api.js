// pinterest/api.js
// Thin wrapper around the official Pinterest REST API v5 (https://api.pinterest.com/v5).
// Every call requires a valid Bearer access token, obtained via pinterest/auth.js.
// No endpoint here is invented — see README.md for links to the exact Pinterest
// docs each call is based on.

import { getValidAccessToken, AuthRequiredError } from "./auth.js";
import { sleep, backoffDelay } from "../utils/utils.js";
import { getSettings } from "../storage/database.js";

const BASE_URL = "https://api.pinterest.com/v5";
const DEFAULT_MAX_RETRIES = 4;

async function getMaxRetries() {
  try {
    const settings = await getSettings();
    return Number.isFinite(settings.maxRetries) ? settings.maxRetries : DEFAULT_MAX_RETRIES;
  } catch {
    return DEFAULT_MAX_RETRIES;
  }
}

export class RateLimitError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = "RateLimitError";
    this.code = "RATE_LIMIT";
    this.retryAfterMs = retryAfterMs;
  }
}

export class PinterestApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = "PinterestApiError";
    this.status = status;
    this.details = details;
  }
}

async function request(path, { method = "GET", body, retryCount = 0, maxRetries } = {}) {
  const accessToken = await getValidAccessToken(); // throws AuthRequiredError if not connected
  const effectiveMaxRetries = maxRetries ?? (await getMaxRetries());

  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (networkErr) {
    if (retryCount < effectiveMaxRetries) {
      await sleep(backoffDelay(retryCount));
      return request(path, { method, body, retryCount: retryCount + 1, maxRetries: effectiveMaxRetries });
    }
    throw new PinterestApiError(`Network error contacting Pinterest: ${networkErr.message}`, 0);
  }

  if (res.status === 429) {
    const retryAfterHeader = res.headers.get("Retry-After");
    const retryAfterMs = retryAfterHeader ? parseInt(retryAfterHeader, 10) * 1000 : backoffDelay(retryCount);
    if (retryCount < effectiveMaxRetries) {
      await sleep(retryAfterMs);
      return request(path, { method, body, retryCount: retryCount + 1, maxRetries: effectiveMaxRetries });
    }
    throw new RateLimitError("Pinterest rate limit reached. Please wait and try again.", retryAfterMs);
  }

  if (res.status === 401) {
    throw new AuthRequiredError("Pinterest authentication expired.");
  }

  if (res.status >= 500 && retryCount < effectiveMaxRetries) {
    await sleep(backoffDelay(retryCount));
    return request(path, { method, body, retryCount: retryCount + 1, maxRetries: effectiveMaxRetries });
  }

  if (!res.ok) {
    let details = null;
    try {
      details = await res.json();
    } catch {
      /* ignore parse failure */
    }
    const message = details?.message || `Pinterest API error (${res.status})`;
    throw new PinterestApiError(message, res.status, details);
  }

  if (res.status === 204) return null;
  return res.json();
}

/** Fetch the authenticated user's basic account info (used to confirm auth + show connected account). */
export async function getMyAccount() {
  return request("/user_account");
}

/**
 * Fetch all boards for the authenticated user, following pagination (bookmark cursor)
 * until exhausted. Pinterest returns up to `page_size` (max 250) boards per page.
 */
export async function listAllBoards() {
  const boards = [];
  let bookmark = null;
  do {
    const qs = new URLSearchParams({ page_size: "100" });
    if (bookmark) qs.set("bookmark", bookmark);
    const page = await request(`/boards?${qs.toString()}`);
    boards.push(...(page.items || []));
    bookmark = page.bookmark || null;
  } while (bookmark);
  return boards;
}

/**
 * Create a Pin from a publicly-accessible image URL. Pinterest's Create Pin endpoint
 * accepts media_source.source_type = "image_url" for exactly this case, so the
 * extension does not need to download and re-upload image bytes itself.
 */
export async function createPin({ boardId, imageUrl, link, title, description }) {
  return request("/pins", {
    method: "POST",
    body: {
      board_id: boardId,
      link,
      title: title ? title.slice(0, 100) : undefined,
      description: description ? description.slice(0, 500) : undefined,
      media_source: {
        source_type: "image_url",
        url: imageUrl,
      },
    },
  });
}
