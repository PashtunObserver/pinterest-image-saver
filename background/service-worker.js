// background/service-worker.js
// MV3 module service worker. Owns: OAuth flow triggering, Pinterest API calls,
// the image-saving job queue, and progress broadcasting to the popup.
//
// Note on MV3 lifecycle: the service worker can be terminated by Chrome after
// ~30s of inactivity. Every network call resets that idle timer, so a job that
// is actively saving images keeps the worker alive. If the worker is still
// killed and later restarted (e.g. after the browser itself restarts), job
// state persisted in chrome.storage.local (see storage/database.js) lets the
// popup show what completed and lets the user resume the remaining items —
// full silent background resumption while the popup is closed and the
// worker is asleep is not something MV3 guarantees, so we persist state
// aggressively instead of relying on the worker never sleeping.

import {
  connectPinterest,
  disconnectPinterest,
  getTokens,
  AuthRequiredError,
} from "../pinterest/auth.js";
import { getMyAccount, listAllBoards, createPin, RateLimitError, PinterestApiError } from "../pinterest/api.js";
import {
  getSettings,
  hasAlreadyBeenSaved,
  addHistoryRecords,
  getActiveJob,
  setActiveJob,
  setLastSelectedBoard,
} from "../storage/database.js";
import { sleep, uid, buildPinDescription } from "../utils/utils.js";

let boardsCache = { data: null, fetchedAt: 0 };
const BOARDS_CACHE_TTL_MS = 60_000;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then(sendResponse)
    .catch((err) => sendResponse(toErrorPayload(err)));
  return true; // keep the message channel open for the async response
});

function toErrorPayload(err) {
  return {
    error: true,
    code: err.code || err.name || "UNKNOWN",
    message: err.message || String(err),
    retryAfterMs: err.retryAfterMs,
  };
}

async function handleMessage(message) {
  switch (message?.type) {
    case "PIS_GET_AUTH_STATUS":
      return getAuthStatus();
    case "PIS_CONNECT":
      await connectPinterest();
      boardsCache = { data: null, fetchedAt: 0 };
      return getAuthStatus();
    case "PIS_DISCONNECT":
      await disconnectPinterest();
      boardsCache = { data: null, fetchedAt: 0 };
      return { ok: true };
    case "PIS_LIST_BOARDS":
      return { boards: await getBoardsCached(message.forceRefresh) };
    case "PIS_START_SAVE_JOB":
      return startSaveJob(message.payload);
    case "PIS_GET_JOB_STATUS":
      return { job: await getActiveJob() };
    case "PIS_RETRY_FAILED":
      return retryFailed();
    case "PIS_CANCEL_JOB":
      return cancelJob();
    default:
      throw new Error(`Unknown message type: ${message?.type}`);
  }
}

async function getAuthStatus() {
  const tokens = await getTokens();
  if (!tokens) return { connected: false };
  try {
    const account = await getMyAccount();
    return { connected: true, account };
  } catch (err) {
    if (err instanceof AuthRequiredError) return { connected: false };
    // Connected but couldn't fetch account details (e.g. transient error) —
    // still report connected so the UI doesn't force a needless reconnect.
    return { connected: true, account: null, warning: err.message };
  }
}

async function getBoardsCached(forceRefresh) {
  const fresh = Date.now() - boardsCache.fetchedAt < BOARDS_CACHE_TTL_MS;
  if (!forceRefresh && fresh && boardsCache.data) return boardsCache.data;
  const boards = await listAllBoards();
  boardsCache = { data: boards, fetchedAt: Date.now() };
  return boards;
}

// --- Save job -----------------------------------------------------------

async function startSaveJob({ images, boardId, pageInfo, allowDuplicates }) {
  if (!boardId) throw new Error("No Pinterest board selected.");
  if (!images?.length) throw new Error("No images selected to save.");

  await setLastSelectedBoard(boardId);

  const job = {
    jobId: uid("job"),
    pageUrl: pageInfo?.url || "",
    pageTitle: pageInfo?.title || "",
    boardId,
    allowDuplicates: !!allowDuplicates,
    total: images.length,
    completedCount: 0,
    successCount: 0,
    failedCount: 0,
    status: "running",
    startedAt: Date.now(),
    results: images.map((img) => ({
      url: img.url,
      alt: img.alt,
      width: img.width,
      height: img.height,
      status: "pending",
      reason: null,
      pinId: null,
    })),
  };

  await setActiveJob(job);
  runJob(job, pageInfo).catch((err) => {
    console.error("Job processing crashed:", err);
  });

  return { jobId: job.jobId };
}

async function runJob(job, pageInfo) {
  const settings = await getSettings();
  const allowDuplicates = job.allowDuplicates || settings.allowDuplicates;

  for (let i = 0; i < job.results.length; i++) {
    const current = await getActiveJob();
    if (!current || current.jobId !== job.jobId || current.status === "cancelled") {
      return; // job was cancelled or replaced
    }

    const item = job.results[i];
    if (item.status !== "pending") continue; // already processed (e.g. on retry)

    try {
      if (!allowDuplicates && (await hasAlreadyBeenSaved(item.url, job.boardId))) {
        item.status = "skipped_duplicate";
        item.reason = "Already saved to this board previously.";
      } else {
        const description = buildPinDescription({
          pageTitle: job.pageTitle,
          altText: item.alt,
          metaDescription: pageInfo?.metaDescription,
        });

        const pin = await createPin({
          boardId: job.boardId,
          imageUrl: item.url,
          link: job.pageUrl || undefined,
          title: job.pageTitle || undefined,
          description,
        });

        item.status = "success";
        item.pinId = pin?.id || null;

        await addHistoryRecords([
          {
            id: uid("hist"),
            sourcePageUrl: job.pageUrl,
            imageUrl: item.url,
            pinId: pin?.id || null,
            boardId: job.boardId,
            timestamp: Date.now(),
            status: "success",
          },
        ]);
      }
    } catch (err) {
      item.status = "failed";
      item.reason = describeError(err);

      await addHistoryRecords([
        {
          id: uid("hist"),
          sourcePageUrl: job.pageUrl,
          imageUrl: item.url,
          pinId: null,
          boardId: job.boardId,
          timestamp: Date.now(),
          status: "failed",
          reason: item.reason,
        },
      ]);

      if (err instanceof RateLimitError && err.retryAfterMs) {
        await sleep(err.retryAfterMs);
      }
    }

    job.completedCount++;
    if (item.status === "success") job.successCount++;
    else if (item.status === "failed") job.failedCount++;

    await setActiveJob(job);
    broadcastProgress(job);

    if (i < job.results.length - 1) {
      await sleep(settings.delayBetweenRequestsMs || 600);
    }
  }

  job.status = "completed";
  job.finishedAt = Date.now();
  await setActiveJob(job);
  broadcastProgress(job);
}

async function retryFailed() {
  const job = await getActiveJob();
  if (!job) throw new Error("No job to retry.");

  const pageInfo = { url: job.pageUrl, title: job.pageTitle };
  let anyReset = false;
  for (const item of job.results) {
    if (item.status === "failed") {
      item.status = "pending";
      item.reason = null;
      anyReset = true;
    }
  }
  if (!anyReset) return { jobId: job.jobId };

  job.status = "running";
  job.failedCount = job.results.filter((r) => r.status === "failed").length;
  job.completedCount = job.results.filter((r) => r.status === "success" || r.status === "skipped_duplicate").length;
  await setActiveJob(job);
  runJob(job, pageInfo).catch((err) => console.error("Retry job crashed:", err));
  return { jobId: job.jobId };
}

async function cancelJob() {
  const job = await getActiveJob();
  if (!job) return { ok: true };
  job.status = "cancelled";
  await setActiveJob(job);
  return { ok: true };
}

function broadcastProgress(job) {
  chrome.runtime.sendMessage({ type: "PIS_JOB_PROGRESS", job }).catch(() => {
    // No popup listening right now — that's fine, state is persisted.
  });
}

function describeError(err) {
  if (err instanceof AuthRequiredError) return "Pinterest authentication expired.";
  if (err instanceof RateLimitError) return "Pinterest rate limit reached.";
  if (err instanceof PinterestApiError) return err.message;
  if (err?.message) return err.message;
  return "Unknown error.";
}
