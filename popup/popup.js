// popup/popup.js
import { getSettings, getLastSelectedBoard } from "../storage/database.js";
import { formatDimensions } from "../utils/utils.js";

const els = {};
document.querySelectorAll("[id]").forEach((el) => (els[el.id] = el));

let state = {
  settings: null,
  tab: null,
  pageInfo: null,
  rawImages: [], // as scanned, before dimension resolution
  images: [], // { url, alt, width, height, valid, selected }
  boards: [],
  filteredBoards: [],
  selectedBoardId: null,
  activeJob: null,
};

init().catch((err) => showFatalError(err));

async function init() {
  bindStaticEvents();
  showView("loadingView", "Checking Pinterest connection…");

  state.settings = await getSettings();
  els.allowDuplicatesToggle.checked = !!state.settings.allowDuplicates;

  const authStatus = await sendMessage({ type: "PIS_GET_AUTH_STATUS" });
  if (authStatus.error || !authStatus.connected) {
    showAuthView(authStatus.error ? authStatus.message : null);
    return;
  }

  await loadMain();
}

function bindStaticEvents() {
  els.connectBtn.addEventListener("click", onConnectClick);
  els.disconnectBtn.addEventListener("click", onDisconnectClick);
  els.optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());
  els.refreshBtn.addEventListener("click", () => loadMain(true));
  els.boardSearch.addEventListener("input", onBoardFilter);
  els.boardSelect.addEventListener("change", onBoardChange);
  els.selectAllBtn.addEventListener("click", () => setAllSelected(true));
  els.deselectAllBtn.addEventListener("click", () => setAllSelected(false));
  els.removeDupesBtn.addEventListener("click", removeDuplicates);
  els.removeInvalidBtn.addEventListener("click", removeInvalid);
  els.saveSelectedBtn.addEventListener("click", () => startSave(false));
  els.saveAllBtn.addEventListener("click", () => startSave(true));
  els.retryFailedBtn.addEventListener("click", onRetryFailed);
  els.allowDuplicatesToggle.addEventListener("change", (e) => {
    // Only affects the next save job; persisted default lives in Options.
    state.settings.allowDuplicates = e.target.checked;
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "PIS_JOB_PROGRESS") {
      state.activeJob = message.job;
      renderProgress();
    }
  });
}

function showView(viewId, loadingMessage) {
  ["authView", "loadingView", "mainView"].forEach((id) => {
    els[id].classList.toggle("hidden", id !== viewId);
  });
  if (viewId === "loadingView" && loadingMessage) {
    els.loadingMessage.textContent = loadingMessage;
  }
  els.disconnectBtn.classList.toggle("hidden", viewId !== "mainView");
}

function showAuthView(message) {
  els.authMessage.textContent = message || "Connect your Pinterest account to get started.";
  showView("authView");
}

function showFatalError(err) {
  console.error(err);
  showAuthView(err.message || "Something went wrong.");
}

async function onConnectClick() {
  els.connectBtn.disabled = true;
  els.authMessage.textContent = "Opening Pinterest authorization…";
  const result = await sendMessage({ type: "PIS_CONNECT" });
  els.connectBtn.disabled = false;
  if (result.error) {
    els.authMessage.textContent = result.message;
    return;
  }
  await loadMain();
}

async function onDisconnectClick() {
  await sendMessage({ type: "PIS_DISCONNECT" });
  showAuthView();
}

// --- Main view load -------------------------------------------------

async function loadMain(forceRescan = false) {
  showView("loadingView", "Scanning page for images…");

  state.tab = await getActiveTab();
  if (!state.tab?.id) {
    showAuthView("Could not access the current tab.");
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: state.tab.id },
      files: ["content/content.js"],
    });
  } catch (err) {
    showView("mainView");
    showJobError(
      "This page can't be scanned (e.g. chrome:// pages or the Chrome Web Store are not accessible to extensions)."
    );
    renderPageInfo({ title: state.tab.title || "", url: state.tab.url || "" });
    renderImages([]);
    return;
  }

  const scanResult = await chrome.tabs
    .sendMessage(state.tab.id, {
      type: "PIS_SCAN_IMAGES",
      options: {
        includeBackground: state.settings.includeBackgroundImages,
        includeLazy: state.settings.includeLazyImages,
      },
    })
    .catch(() => null);

  state.pageInfo = scanResult?.page || { title: state.tab.title, url: state.tab.url };
  state.rawImages = scanResult?.images || [];

  showView("loadingView", "Checking image sizes…");
  state.images = await resolveDimensionsAndValidate(state.rawImages);

  showView("mainView");
  renderPageInfo(state.pageInfo);
  renderImages(state.images);
  clearJobError();

  await loadBoards(forceRescan);
  await checkExistingJob();
}

function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0]));
  });
}

function renderPageInfo(pageInfo) {
  els.pageTitle.textContent = pageInfo?.title || "Untitled page";
  els.pageUrl.textContent = pageInfo?.url || "";
}

/** For images missing width/height (background-image, dynamic, og:image), load them to get real dimensions. */
async function resolveDimensionsAndValidate(rawImages) {
  const { minWidth, minHeight } = state.settings;

  const withDims = await Promise.all(
    rawImages.map(async (img) => {
      let { width, height } = img;
      if (!width || !height) {
        const measured = await measureImage(img.url).catch(() => null);
        if (measured) {
          width = measured.width;
          height = measured.height;
        }
      }
      const valid = !!(width && height && width >= minWidth && height >= minHeight);
      return { ...img, width, height, valid, selected: valid };
    })
  );

  return withDims;
}

function measureImage(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error("failed to load"));
    };
    img.src = url;
  });
}

function renderImages(images) {
  els.imagesFoundLabel.textContent = `Images Found: ${images.length}`;
  els.imageGrid.innerHTML = "";
  els.imageGridEmpty.classList.toggle("hidden", images.length > 0);

  images.forEach((img, index) => {
    const card = document.createElement("div");
    card.className = "image-card" + (img.selected ? " selected" : "") + (img.valid ? "" : " invalid");
    card.title = `${img.url}\n${formatDimensions(img.width, img.height)}`;

    const thumb = document.createElement("img");
    thumb.src = img.url;
    thumb.loading = "lazy";
    thumb.alt = img.alt || "";
    thumb.referrerPolicy = "no-referrer";

    const dims = document.createElement("div");
    dims.className = "dims";
    dims.textContent = formatDimensions(img.width, img.height) + (img.valid ? "" : " (too small)");

    const check = document.createElement("div");
    check.className = "check";
    check.textContent = img.selected ? "✓" : "";

    card.appendChild(thumb);
    card.appendChild(dims);
    card.appendChild(check);

    card.addEventListener("click", () => {
      img.selected = !img.selected;
      renderImages(state.images);
    });

    els.imageGrid.appendChild(card);
  });

  updateSelectedCount();
}

function updateSelectedCount() {
  const count = state.images.filter((i) => i.selected).length;
  els.selectedCount.textContent = `Selected: ${count}`;
}

function setAllSelected(selected) {
  state.images.forEach((i) => (i.selected = selected && i.valid));
  renderImages(state.images);
}

function removeDuplicates() {
  const seen = new Set();
  state.images = state.images.filter((img) => {
    if (seen.has(img.url)) return false;
    seen.add(img.url);
    return true;
  });
  renderImages(state.images);
}

function removeInvalid() {
  state.images = state.images.filter((img) => img.valid);
  renderImages(state.images);
}

// --- Boards -----------------------------------------------------------

async function loadBoards(forceRefresh = false) {
  const result = await sendMessage({ type: "PIS_LIST_BOARDS", forceRefresh });
  if (result.error) {
    showJobError(`Could not load Pinterest boards: ${result.message}`);
    return;
  }
  state.boards = result.boards || [];
  state.filteredBoards = state.boards;

  const lastBoard = await getLastSelectedBoard();
  state.selectedBoardId = lastBoard && state.boards.some((b) => b.id === lastBoard) ? lastBoard : state.boards[0]?.id || null;

  renderBoards();
}

function renderBoards() {
  els.boardSelect.innerHTML = "";
  if (!state.filteredBoards.length) {
    const opt = document.createElement("option");
    opt.textContent = "No boards found";
    opt.disabled = true;
    els.boardSelect.appendChild(opt);
    return;
  }
  for (const board of state.filteredBoards) {
    const opt = document.createElement("option");
    opt.value = board.id;
    const privacy = board.privacy ? ` (${board.privacy.toLowerCase()})` : "";
    opt.textContent = `${board.name}${privacy}`;
    if (board.id === state.selectedBoardId) opt.selected = true;
    els.boardSelect.appendChild(opt);
  }
}

function onBoardFilter(e) {
  const q = e.target.value.trim().toLowerCase();
  state.filteredBoards = q ? state.boards.filter((b) => b.name.toLowerCase().includes(q)) : state.boards;
  renderBoards();
}

function onBoardChange(e) {
  state.selectedBoardId = e.target.value;
}

// --- Save job -----------------------------------------------------------

async function startSave(all) {
  clearJobError();
  if (!state.selectedBoardId) {
    showJobError("Please select a Pinterest board first.");
    return;
  }

  const candidates = state.images.filter((i) => i.valid && (all || i.selected));
  if (!candidates.length) {
    showJobError("No eligible images selected to save.");
    return;
  }

  const payload = {
    images: candidates.map(({ url, alt, width, height }) => ({ url, alt, width, height })),
    boardId: state.selectedBoardId,
    pageInfo: state.pageInfo,
    allowDuplicates: els.allowDuplicatesToggle.checked,
  };

  const result = await sendMessage({ type: "PIS_START_SAVE_JOB", payload });
  if (result.error) {
    showJobError(result.message);
    return;
  }

  els.progressBox.classList.remove("hidden");
  els.progressDone.classList.add("hidden");
  els.retryFailedBtn.classList.add("hidden");
  await checkExistingJob();
}

async function checkExistingJob() {
  const result = await sendMessage({ type: "PIS_GET_JOB_STATUS" });
  if (result.error || !result.job) return;
  state.activeJob = result.job;
  renderProgress();
}

async function onRetryFailed() {
  els.retryFailedBtn.disabled = true;
  const result = await sendMessage({ type: "PIS_RETRY_FAILED" });
  els.retryFailedBtn.disabled = false;
  if (result.error) {
    showJobError(result.message);
    return;
  }
  els.progressDone.classList.add("hidden");
}

function renderProgress() {
  const job = state.activeJob;
  if (!job) return;

  els.progressBox.classList.remove("hidden");
  const pct = job.total ? Math.round((job.completedCount / job.total) * 100) : 0;
  els.progressBarFill.style.width = `${pct}%`;
  els.progressCount.textContent = `${job.completedCount} / ${job.total}`;
  els.statSuccess.textContent = `Successful: ${job.successCount}`;
  els.statFailed.textContent = `Failed: ${job.failedCount}`;
  els.statRemaining.textContent = `Remaining: ${Math.max(job.total - job.completedCount, 0)}`;

  els.failureList.innerHTML = "";
  job.results
    .filter((r) => r.status === "failed")
    .slice(-8)
    .forEach((r) => {
      const line = document.createElement("div");
      line.textContent = `✗ ${truncateMiddle(r.url)} — ${r.reason || "Unknown error"}`;
      els.failureList.appendChild(line);
    });

  if (job.status === "completed" || job.status === "cancelled") {
    els.progressLabel.textContent = job.status === "cancelled" ? "Cancelled" : "Saving images…";
    els.progressDone.classList.remove("hidden");
    els.doneSummary.textContent = `Total: ${job.total}    Saved: ${job.successCount}    Failed: ${job.failedCount}`;
    els.retryFailedBtn.classList.toggle("hidden", job.failedCount === 0);
  } else {
    els.progressLabel.textContent = "Saving images…";
    els.progressDone.classList.add("hidden");
  }
}

function truncateMiddle(url, max = 46) {
  if (url.length <= max) return url;
  const half = Math.floor((max - 3) / 2);
  return url.slice(0, half) + "..." + url.slice(-half);
}

function showJobError(message) {
  els.jobError.textContent = message;
  els.jobError.classList.remove("hidden");
}

function clearJobError() {
  els.jobError.textContent = "";
  els.jobError.classList.add("hidden");
}

// --- Messaging helper -----------------------------------------------------

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ error: true, message: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || {});
    });
  });
}
