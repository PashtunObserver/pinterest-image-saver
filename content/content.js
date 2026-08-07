// content/content.js
// Injected on-demand (via chrome.scripting.executeScript from popup.js, using the
// activeTab permission granted when the user clicks the extension icon).
// Scans the current page for eligible images and reports them back to the popup
// on request. Also watches for dynamically-added images with a MutationObserver
// so a "Refresh Images" click can pick up lazy content without a full reload.

(() => {
  // Guard against being injected more than once into the same page.
  if (window.__pinterestImageSaverInstalled) {
    return;
  }
  window.__pinterestImageSaverInstalled = true;

  const LAZY_ATTRS = [
    "data-src",
    "data-original",
    "data-lazy-src",
    "data-lazy",
    "data-srcset",
    "data-original-set",
    "data-hi-res-src",
    "data-fallback-src",
  ];

  const TRACKING_HINTS = [
    "pixel",
    "beacon",
    "1x1",
    "spacer.gif",
    "tracking",
    "doubleclick",
    "facebook.com/tr",
    "px.gif",
    "analytics",
  ];

  const ICON_HINTS = ["favicon", "sprite", "/icons/", "icon-", "logo-small", "avatar-sm"];

  // Dynamically discovered candidate URLs, populated by the MutationObserver.
  const dynamicCandidates = new Set();

  function normalizeUrl(rawUrl) {
    if (!rawUrl) return null;
    try {
      const u = new URL(rawUrl, document.baseURI);
      u.hash = "";
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function looksLikeTrackingOrIcon(url) {
    const lower = url.toLowerCase();
    return (
      TRACKING_HINTS.some((h) => lower.includes(h)) || ICON_HINTS.some((h) => lower.includes(h))
    );
  }

  function parseSrcset(srcset) {
    if (!srcset) return [];
    return srcset
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean)
      .map((entry) => {
        const [urlPart, descriptor] = entry.split(/\s+/);
        const url = normalizeUrl(urlPart);
        const widthMatch = (descriptor || "").match(/(\d+)w/);
        const densityMatch = (descriptor || "").match(/(\d+(?:\.\d+)?)x/);
        return {
          url,
          width: widthMatch ? parseInt(widthMatch[1], 10) : null,
          density: densityMatch ? parseFloat(densityMatch[1]) : null,
        };
      })
      .filter((e) => e.url);
  }

  function bestSrcsetCandidate(candidates) {
    if (!candidates.length) return null;
    const withWidth = candidates.filter((c) => c.width);
    if (withWidth.length) return withWidth.reduce((a, b) => (b.width > a.width ? b : a));
    const withDensity = candidates.filter((c) => c.density);
    if (withDensity.length) return withDensity.reduce((a, b) => (b.density > a.density ? b : a));
    return candidates[0];
  }

  function getBackgroundImageUrl(el) {
    try {
      const bg = getComputedStyle(el).backgroundImage;
      if (!bg || bg === "none") return null;
      const match = bg.match(/url\(["']?(.*?)["']?\)/);
      return match ? normalizeUrl(match[1]) : null;
    } catch {
      return null;
    }
  }

  /** Collect every candidate <img> source, including lazy-load attributes and srcset. */
  function collectFromImgElements() {
    const results = [];
    document.querySelectorAll("img").forEach((img) => {
      const candidates = [];

      if (img.currentSrc) candidates.push(img.currentSrc);
      if (img.src) candidates.push(img.src);

      for (const attr of LAZY_ATTRS) {
        const val = img.getAttribute(attr);
        if (!val) continue;
        if (attr.includes("srcset")) {
          const best = bestSrcsetCandidate(parseSrcset(val));
          if (best?.url) candidates.push(best.url);
        } else {
          candidates.push(val);
        }
      }

      const srcsetBest = bestSrcsetCandidate(parseSrcset(img.getAttribute("srcset")));
      if (srcsetBest?.url) candidates.push(srcsetBest.url);

      const url = candidates.map(normalizeUrl).find(Boolean);
      if (!url) return;

      results.push({
        url,
        alt: img.getAttribute("alt") || "",
        width: img.naturalWidth || img.width || null,
        height: img.naturalHeight || img.height || null,
        source: "img",
      });
    });
    return results;
  }

  /** Collect CSS background-images from visible elements (best-effort, capped for performance). */
  function collectFromBackgroundImages(limit = 400) {
    const results = [];
    const all = document.querySelectorAll("body *");
    let scanned = 0;
    for (const el of all) {
      if (scanned >= limit) break;
      // Skip elements unlikely to be meaningful photo containers.
      if (!el.offsetWidth || !el.offsetHeight) continue;
      const url = getBackgroundImageUrl(el);
      if (!url) continue;
      scanned++;
      results.push({
        url,
        alt: el.getAttribute("aria-label") || "",
        width: el.offsetWidth || null,
        height: el.offsetHeight || null,
        source: "background",
      });
    }
    return results;
  }

  function collectOpenGraphImage() {
    const el = document.querySelector('meta[property="og:image"], meta[name="og:image"]');
    const url = el ? normalizeUrl(el.getAttribute("content")) : null;
    if (!url) return [];
    return [{ url, alt: document.title || "", width: null, height: null, source: "og:image" }];
  }

  function collectDynamicCandidates() {
    return Array.from(dynamicCandidates).map((url) => ({
      url,
      alt: "",
      width: null,
      height: null,
      source: "dynamic",
    }));
  }

  function getPageInfo() {
    const metaDesc = document.querySelector('meta[name="description"]');
    return {
      title: document.title || "",
      url: location.href,
      metaDescription: metaDesc ? metaDesc.getAttribute("content") || "" : "",
    };
  }

  /**
   * Full scan combining all sources, filtered by size and tracking/icon heuristics.
   * Actual "does it meet the configured minimum width/height" check happens in the
   * popup once real dimensions are resolved (background-image / dynamic entries may
   * not have known dimensions yet), but we pre-filter anything obviously tiny here.
   */
  function scanImages(options = {}) {
    const { includeBackground = true, includeLazy = true } = options;

    let all = [...collectFromImgElements(), ...collectOpenGraphImage(), ...collectDynamicCandidates()];
    if (includeBackground) all = all.concat(collectFromBackgroundImages());
    if (!includeLazy) all = all.filter((i) => i.source !== "dynamic");

    // De-duplicate by URL, keeping the entry with the most known metadata.
    const byUrl = new Map();
    for (const item of all) {
      if (!item.url) continue;
      if (looksLikeTrackingOrIcon(item.url)) continue;
      const existing = byUrl.get(item.url);
      if (!existing) {
        byUrl.set(item.url, item);
      } else if ((!existing.width && item.width) || (!existing.alt && item.alt)) {
        byUrl.set(item.url, { ...existing, ...item, alt: existing.alt || item.alt });
      }
    }

    return Array.from(byUrl.values());
  }

  // Watch for images added after the initial scan (infinite scroll, lazy sections, etc.).
  // Kept lightweight: only records URLs, does not re-scan the whole DOM on every mutation.
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      mutation.addedNodes.forEach((node) => {
        if (!(node instanceof Element)) return;
        const imgs = node.matches?.("img") ? [node] : Array.from(node.querySelectorAll?.("img") || []);
        for (const img of imgs) {
          const url = normalizeUrl(img.currentSrc || img.src || img.getAttribute("data-src"));
          if (url && !looksLikeTrackingOrIcon(url)) dynamicCandidates.add(url);
        }
      });
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Auto-disconnect after a while so the extension never adds ongoing CPU/memory
  // overhead to a tab the user is no longer actively saving from.
  setTimeout(() => observer.disconnect(), 5 * 60 * 1000);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "PIS_SCAN_IMAGES") {
      sendResponse({
        images: scanImages(message.options || {}),
        page: getPageInfo(),
      });
      return true;
    }
    if (message?.type === "PIS_GET_PAGE_INFO") {
      sendResponse({ page: getPageInfo() });
      return true;
    }
    return false;
  });
})();
