// utils/utils.js
// Small, dependency-free helper functions shared across the extension.
// Loaded as an ES module.

/** Sleep for N milliseconds. */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exponential backoff delay with jitter.
 * attempt is 0-based.
 */
export function backoffDelay(attempt, baseMs = 800, maxMs = 20000) {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  const jitter = Math.random() * exp * 0.25;
  return Math.floor(exp * 0.75 + jitter);
}

/** Generate a reasonably unique id (not cryptographically secure, fine for local job/dedupe ids). */
export function uid(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Normalize an image URL: strips fragment, keeps query (some CDNs need it), resolves relative URLs. */
export function normalizeUrl(rawUrl, baseUrl) {
  try {
    const u = new URL(rawUrl, baseUrl);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/** Best-effort file extension from a URL, ignoring query strings. */
export function getExtension(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.toLowerCase();
    const match = path.match(/\.(jpe?g|png|gif|webp|avif|bmp|svg)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

const TRACKING_PIXEL_HINTS = [
  "pixel",
  "beacon",
  "1x1",
  "spacer",
  "tracking",
  "analytics",
  "doubleclick",
  "facebook.com/tr",
  "px.gif",
];

const ICON_HINTS = ["favicon", "sprite", "icon-", "/icons/", "logo-small", "avatar-sm"];

export function looksLikeTrackingOrIcon(url) {
  const lower = url.toLowerCase();
  return (
    TRACKING_PIXEL_HINTS.some((h) => lower.includes(h)) ||
    ICON_HINTS.some((h) => lower.includes(h))
  );
}

/** Parse the srcset attribute into an array of {url, width}. */
export function parseSrcset(srcset, baseUrl) {
  if (!srcset) return [];
  return srcset
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const parts = entry.split(/\s+/);
      const url = normalizeUrl(parts[0], baseUrl);
      const descriptor = parts[1] || "";
      const widthMatch = descriptor.match(/(\d+)w/);
      const densityMatch = descriptor.match(/(\d+(?:\.\d+)?)x/);
      return {
        url,
        width: widthMatch ? parseInt(widthMatch[1], 10) : null,
        density: densityMatch ? parseFloat(densityMatch[1]) : null,
      };
    })
    .filter((e) => !!e.url);
}

/** Pick the highest-resolution candidate from a parsed srcset list. */
export function bestSrcsetCandidate(candidates) {
  if (!candidates.length) return null;
  const withWidth = candidates.filter((c) => c.width);
  if (withWidth.length) {
    return withWidth.reduce((a, b) => (b.width > a.width ? b : a));
  }
  const withDensity = candidates.filter((c) => c.density);
  if (withDensity.length) {
    return withDensity.reduce((a, b) => (b.density > a.density ? b : a));
  }
  return candidates[0];
}

/** Truncate text to a max length without cutting mid-word where possible. */
export function truncate(text, maxLen) {
  if (!text) return "";
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut) + "…";
}

/** Build a clean, non-spammy Pin description from available metadata. */
export function buildPinDescription({ pageTitle, altText, metaDescription }) {
  const parts = [];
  if (altText && altText.trim().length > 3) parts.push(altText.trim());
  else if (metaDescription) parts.push(truncate(metaDescription.trim(), 160));
  else if (pageTitle) parts.push(pageTitle.trim());
  return truncate(parts.join(" — "), 500);
}

/** Simple concurrency-limited task runner. tasks: array of functions returning Promises. */
export async function runWithConcurrency(tasks, limit, onEach) {
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const index = cursor++;
      try {
        const result = await tasks[index]();
        results[index] = { ok: true, result };
        if (onEach) await onEach(index, results[index]);
      } catch (err) {
        results[index] = { ok: false, error: err?.message || String(err) };
        if (onEach) await onEach(index, results[index]);
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/** Format bytes-like dimensions for display, e.g. "1200 × 800". */
export function formatDimensions(width, height) {
  if (!width || !height) return "Unknown size";
  return `${width} × ${height}`;
}
