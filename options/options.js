// options/options.js
import { getSettings, saveSettings, getHistory, clearHistory } from "../storage/database.js";
import { getAuthConfig, setAuthConfig } from "../pinterest/auth.js";

const els = {};
document.querySelectorAll("[id]").forEach((el) => (els[el.id] = el));

init();

async function init() {
  const [settings, authConfig, history] = await Promise.all([getSettings(), getAuthConfig(), getHistory()]);

  els.clientId.value = authConfig.clientId || "";
  els.proxyUrl.value = authConfig.proxyUrl || "";

  els.minWidth.value = settings.minWidth;
  els.minHeight.value = settings.minHeight;
  els.includeBackgroundImages.checked = settings.includeBackgroundImages;
  els.includeLazyImages.checked = settings.includeLazyImages;
  els.removeDuplicatesAuto.checked = settings.removeDuplicatesAuto;
  els.delayBetweenRequestsMs.value = settings.delayBetweenRequestsMs;
  els.maxRetries.value = settings.maxRetries;
  els.allowDuplicates.checked = settings.allowDuplicates;

  els.historyCount.textContent = `${history.length} image${history.length === 1 ? "" : "s"} processed`;

  await refreshAccountStatus();

  els.saveAuthConfigBtn.addEventListener("click", onSaveAuthConfig);
  els.saveSettingsBtn.addEventListener("click", onSaveSettings);
  els.reconnectBtn.addEventListener("click", onReconnect);
  els.disconnectBtn.addEventListener("click", onDisconnect);
  els.clearHistoryBtn.addEventListener("click", onClearHistory);
}

async function refreshAccountStatus() {
  const status = await sendMessage({ type: "PIS_GET_AUTH_STATUS" });
  if (status.connected) {
    const username = status.account?.username ? `@${status.account.username}` : "Connected";
    els.connectedAccount.textContent = username;
  } else {
    els.connectedAccount.textContent = "Not connected";
  }
}

async function onSaveAuthConfig() {
  await setAuthConfig({
    clientId: els.clientId.value.trim(),
    proxyUrl: els.proxyUrl.value.trim(),
  });
  flashSaved(els.authConfigSaved);
}

async function onSaveSettings() {
  await saveSettings({
    minWidth: clampInt(els.minWidth.value, 0, 1),
    minHeight: clampInt(els.minHeight.value, 0, 1),
    includeBackgroundImages: els.includeBackgroundImages.checked,
    includeLazyImages: els.includeLazyImages.checked,
    removeDuplicatesAuto: els.removeDuplicatesAuto.checked,
    delayBetweenRequestsMs: clampInt(els.delayBetweenRequestsMs.value, 0, 200),
    maxRetries: clampInt(els.maxRetries.value, 0, 3),
    allowDuplicates: els.allowDuplicates.checked,
  });
  flashSaved(els.settingsSaved);
}

function clampInt(value, min, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n) || n < min) return fallback;
  return n;
}

function flashSaved(el) {
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 1800);
}

async function onReconnect() {
  const result = await sendMessage({ type: "PIS_CONNECT" });
  if (result.error) {
    alert(result.message);
    return;
  }
  await refreshAccountStatus();
}

async function onDisconnect() {
  await sendMessage({ type: "PIS_DISCONNECT" });
  await refreshAccountStatus();
}

async function onClearHistory() {
  if (!confirm("Clear all local save history? This cannot be undone.")) return;
  await clearHistory();
  els.historyCount.textContent = "0 images processed";
}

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
