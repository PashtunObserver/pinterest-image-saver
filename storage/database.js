// storage/database.js
// Small local "database" built on chrome.storage.local. Tracks which
// (imageUrl, boardId) pairs have already been turned into Pins, so the
// extension can avoid creating duplicate Pins on repeat runs.
//
// Record shape:
// {
//   id, sourcePageUrl, imageUrl, pinId, boardId, timestamp, status: 'success'|'failed',
//   reason
// }

const HISTORY_KEY = "pis_history";
const SETTINGS_KEY = "pis_settings";
const JOB_KEY = "pis_active_job";
const LAST_BOARD_KEY = "pis_last_board";

const DEFAULT_SETTINGS = {
  minWidth: 200,
  minHeight: 200,
  includeBackgroundImages: true,
  includeLazyImages: true,
  removeDuplicatesAuto: true,
  delayBetweenRequestsMs: 600,
  concurrency: 2,
  maxRetries: 3,
  allowDuplicates: false,
};

export async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const updated = { ...current, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: updated });
  return updated;
}

export async function getHistory() {
  const stored = await chrome.storage.local.get(HISTORY_KEY);
  return stored[HISTORY_KEY] || [];
}

export async function addHistoryRecords(records) {
  const history = await getHistory();
  const updated = history.concat(records);
  // Keep history from growing unbounded; retain the most recent 5000 entries.
  const trimmed = updated.slice(-5000);
  await chrome.storage.local.set({ [HISTORY_KEY]: trimmed });
}

export async function clearHistory() {
  await chrome.storage.local.set({ [HISTORY_KEY]: [] });
}

/** Was this exact image already successfully saved to this board? */
export async function hasAlreadyBeenSaved(imageUrl, boardId) {
  const history = await getHistory();
  return history.some(
    (r) => r.imageUrl === imageUrl && r.boardId === boardId && r.status === "success"
  );
}

export async function getLastSelectedBoard() {
  const stored = await chrome.storage.local.get(LAST_BOARD_KEY);
  return stored[LAST_BOARD_KEY] || null;
}

export async function setLastSelectedBoard(boardId) {
  await chrome.storage.local.set({ [LAST_BOARD_KEY]: boardId });
}

// --- Job state (for resume-after-popup-close support) -----------------

export async function getActiveJob() {
  const stored = await chrome.storage.local.get(JOB_KEY);
  return stored[JOB_KEY] || null;
}

export async function setActiveJob(job) {
  await chrome.storage.local.set({ [JOB_KEY]: job });
}

export async function clearActiveJob() {
  await chrome.storage.local.remove(JOB_KEY);
}
