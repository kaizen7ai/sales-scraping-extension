/**
 * What a run produces: the queue, the counts and the qualified people. The next run
 * replaces it all. Someone rejected leaves only a lead id behind, to spot repeats.
 *
 * It lives in chrome.storage.local rather than in memory because MV3 kills idle service
 * workers, and a run that paused between pages would lose everything at the first one.
 */

import { profileUrl } from "./urls.js";

const KEY = "run";

const EMPTY = {
  startedAt: null,
  query: null,
  seen: [],          // lead ids, for dedupe across pages
  pending: [],       // captured, still to be enriched
  qualified: [],     // {url, name, title} -- the file
  counts: { captured: 0, enriched: 0, failed: 0, yes: 0, no: 0 },
  finishedAt: null,
  stoppedBecause: null,
  captureComplete: false,   // the search's last page was captured
};

// --- pure: the parts worth testing ------------------------------------------------

/**
 * The public profile when enrichment captured one. Otherwise the lead's Sales Navigator
 * id as an ordinary linkedin.com/in/ link (urls.js), since a Sales Navigator link opens
 * only for someone with a Sales Navigator seat.
 */
export function urlFor(lead) {
  if (lead.profile_url) return lead.profile_url;
  const path = lead.lead_url || "";
  return profileUrl(path.startsWith("http") ? path : "https://www.linkedin.com" + path);
}

/** One URL per line, nothing else. A trailing newline so the file ends properly. */
export function buildTxt(qualified) {
  return qualified.map((q) => q.url).join("\n") + (qualified.length ? "\n" : "");
}

/** The filename: when the snapshot was taken. UTC, since the reader may be elsewhere. */
export function exportName(when = new Date(), prefix = "leads", ext = "txt") {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${prefix}-${when.getUTCFullYear()}-${p(when.getUTCMonth() + 1)}-` +
         `${p(when.getUTCDate())}_${p(when.getUTCHours())}${p(when.getUTCMinutes())}` +
         `${p(when.getUTCSeconds())}Z.${ext}`;
}

/** A one-line summary for the popup. */
export function summarize(run) {
  const c = run.counts;
  return `${c.yes} qualified of ${c.captured} captured` +
         (c.failed ? `, ${c.failed} failed` : "");
}

// --- stored: the run itself --------------------------------------------------------

export async function getRun() {
  const stored = await chrome.storage.local.get(KEY);
  // Up to 2.8.0 a run also held a log of everyone seen. Left out, the next save drops it.
  const { log, ...run } = stored[KEY] || {};
  return { ...EMPTY, ...run };
}

/** Delete the logs earlier versions kept: the people seen, and the run events. */
export async function dropOldLogs() {
  await chrome.storage.local.remove("runEvents");
  const stored = await chrome.storage.local.get(KEY);
  if (stored[KEY] && stored[KEY].log) await putRun(await getRun());
}

async function putRun(run) {
  await chrome.storage.local.set({ [KEY]: run });
  return run;
}

/** Begin a run, discarding whatever the last one produced. */
export async function startRun(query) {
  return putRun({ ...EMPTY, startedAt: Date.now(), query: query || null,
                  counts: { ...EMPTY.counts } });
}

export async function clearRun() {
  await chrome.storage.local.remove(KEY);
}

/**
 * Record a page's worth of cards.
 *
 * Everyone new is queued to have their lead page read. Duplicates across pages are
 * ignored: Sales Navigator repeats people when the result set shifts under you.
 */
export async function addCaptured(leads) {
  const run = await getRun();
  const seen = new Set(run.seen);
  let added = 0;

  for (const lead of leads) {
    if (!lead || !lead.lead_id || seen.has(lead.lead_id)) continue;
    seen.add(lead.lead_id);
    run.counts.captured += 1;
    added += 1;
    run.pending.push(lead);
  }

  run.seen = [...seen];
  await putRun(run);
  return { added, pending: run.pending.length };
}

/**
 * The next batch to work on, left on the queue until each one is recorded.
 *
 * Handing a batch out used to remove it, which put everyone in it between two stools:
 * no longer waiting, not yet enriched. The popup showed "Waiting 0" with two dozen
 * people still to visit, and the counts did not add up until the batch happened to
 * finish. Leaving them queued until recordResult takes them off is what makes
 *
 *     captured = enriched + failed + waiting
 *
 * true at every moment rather than only at the end. It also means a worker killed
 * mid-batch leaves its leads queued instead of dropping them.
 */
export async function takePending(n) {
  const run = await getRun();
  return run.pending.slice(0, n);
}

/** Record one enrichment outcome, and take the lead off the queue. */
export async function recordResult(lead, data, verdict) {
  const run = await getRun();
  // Off the queue only now that there is an outcome to put against it.
  run.pending = run.pending.filter((p) => p.lead_id !== lead.lead_id);
  if (!data || !data.ok) {
    run.counts.failed += 1;                 // not a rejection: the rules never saw them
    return putRun(run);
  }
  run.counts.enriched += 1;
  if (verdict === "YES") {
    run.counts.yes += 1;
    run.qualified.push({
      url: urlFor({ ...lead, ...data }),
      name: data.full_name || lead.full_name || null,
      title: data.title || lead.title || null,
    });
  } else {
    run.counts.no += 1;
  }
  return putRun(run);
}

export async function markCaptureComplete() {
  const run = await getRun();
  run.captureComplete = true;
  return putRun(run);
}

export async function finishRun(reason) {
  const run = await getRun();
  run.finishedAt = Date.now();
  run.stoppedBecause = reason || null;
  return putRun(run);
}

/**
 * download.txt: the leads added since the last download (history.js keeps the list).
 * A data: URL is fine here -- this list is short.
 */
export async function downloadTxt(list = []) {
  if (!list.length) return { ok: false, error: "nothing new since the last download" };
  return handOver(buildTxt(list), "text/plain", "download.txt", list.length);
}

/**
 * A Blob where the browser has one: Firefox's background page does and its downloads
 * refuse data: URLs. Chrome's service worker has no URL.createObjectURL, so it takes a
 * data: URL, and these files are small enough that it does not matter.
 */
async function handOver(text, mime, filename, count) {
  const blobs = typeof URL.createObjectURL === "function";
  const url = blobs ? URL.createObjectURL(new Blob([text], { type: mime }))
                    : `data:${mime};charset=utf-8,` + encodeURIComponent(text);
  const id = await chrome.downloads.download({ url, filename, saveAs: false });
  if (blobs) setTimeout(() => URL.revokeObjectURL(url), 60000);
  return { ok: true, id, filename, count };
}
