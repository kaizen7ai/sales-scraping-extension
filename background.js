/**
 * Service worker: drives the two stages against the client's logged-in session.
 *
 *   CAPTURE  walks a Sales Navigator search result set. Reads cards, clicks the real
 *            Next button. ~1 page load per 25 leads.
 *   ENRICH   opens the lead page of everyone captured, reads the full
 *            profile, scores it. 1 page load per person -- the expensive, exposed stage.
 *
 * The AI decides who qualifies, against the user's criteria (ai.js). The results live in
 * chrome.storage.local (results.js). The deliverable is each qualified lead's URL, sent
 * to the user's Telegram chat in batches when a bot is set up (telegram.js), and
 * downloadable as a .txt either way. Only the history is kept between runs (history.js):
 * the next Start replaces the last result set.
 *
 * Two rules matter more than anything else here:
 *
 *   1. Consecutive failures stop the run. In August an earlier version recorded the
 *      error and carried on: 2,168 attempts against 1,985 failures, hours of requests
 *      into a login wall. That pattern is far more visible than the reading it was
 *      attempting, so the breaker is not optional and not user-tunable downward here.
 *   2. Capture is cheap and enrichment is not: one page load per ~25 people against one
 *      per person, on the client's own account.
 *
 * MV3 kills idle service workers, so no state lives in memory -- everything that must
 * survive a restart is in chrome.storage, and every loop is re-entrant.
 */

import * as ai from "./ai.js";
import { loadConfig } from "./config.js";
import * as results from "./results.js";
import { notifyTelegram, finishedMessage, getTelegram, setTelegram, notifyEvent as tgEvent,
         queueLead, flushLeadBatch, telegramStatus, pollCommands, pollStatus, pollNote,
         escapeHtml, leadsSent, resetLeadsSent, getName, setName } from "./telegram.js";
import { NEED_LIMIT, parseLimit, getLimit, setLimit, countLead, resetCounts,
         leadProgress } from "./leadlimit.js";
import * as history from "./history.js";

const VERSION = chrome.runtime.getManifest().version;

/** A run event, for Telegram when that is set up. Not awaited: it must not hold up the run. */
function noteEvent(message) {
  tgEvent(message);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (lo, hi) => Math.floor(lo + Math.random() * (hi - lo));

async function state() {
  const s = await chrome.storage.session.get([
    "phase", "running", "paused", "tabId", "current", "currentName", "nextAt", "stats",
    "page", "stopReason",
  ]);
  return {
    phase: s.phase || null,                 // 'capture' | 'enrich'
    running: s.running || false,
    // Paused keeps the run alive and the queue intact; only Stop ends it.
    paused: s.paused || false,
    // Why the run ended. Held separately from stats.lastError because the generic
    // end-of-run message used to overwrite it, and the breaker's "check you are still
    // signed in" is the single most useful thing this tool ever says.
    stopReason: s.stopReason || null,
    tabId: s.tabId === undefined ? null : s.tabId,
    current: s.current || null,
    currentName: s.currentName || null,
    nextAt: s.nextAt || 0,
    page: s.page || 0,
    // Only what results.js does not already count: the breaker's streak, and the
    // line the popup shows. Keeping a second copy of captured/enriched/failed here
    // meant two sets of numbers that could disagree about the same run.
    stats: s.stats || { streak: 0, lastError: null },
  };
}
const setState = (patch) => chrome.storage.session.set(patch);

// --- who to find ------------------------------------------------------------------
//
// `brief` is what the user wrote; `criteria` is the brief as the AI read it, one line
// each, which the user may have edited.
//
// The criteria are frozen into the run at Start, in session storage beside the rest of
// the run's state: an edit made mid-run applies from the next Start, so one run judges
// everyone by the same list, and a restarted worker picks up the same list.

async function filters() {
  const { filters: f } = await chrome.storage.local.get("filters");
  return {
    brief: String((f && f.brief) || ""),
    criteria: (f && Array.isArray(f.criteria) ? f.criteria : [])
      .map((c) => String(c || "").trim()).filter(Boolean),
  };
}

async function saveFilters({ brief, criteria }) {
  await chrome.storage.local.set({ filters: { brief, criteria } });
  return filters();
}

/**
 * Have the AI read a brief into criteria, and keep them -- unless the brief was changed
 * while it was reading. A failure keeps the criteria there were.
 */
async function interpretBrief(brief) {
  const r = await ai.parseBrief(brief);
  if (r.ok && (await filters()).brief === brief) await saveFilters({ brief, criteria: r.criteria });
  return r;
}

// Saved searches: { name, brief, criteria }. These three are there to start from. Once the
// user saves or deletes one, the stored list is the whole list -- unless it is empty: with
// everything deleted, these come back.
const STARTERS = [
  { name: "Software", brief: "Software engineer working in AI, full-stack or data, 10+ years of experience",
    criteria: ["Current job is hands-on software work or technical leadership of it",
               "Has worked in AI, full-stack development or data engineering",
               "Has at least 10 years of professional experience"] },
  { name: "Finance", brief: "Finance professional with 10+ years of experience",
    criteria: ["Current job is in finance, such as financial analysis, investment, accounting or corporate finance",
               "Has at least 10 years of experience in finance"] },
  { name: "Medical", brief: "Medical doctor with 10+ years of experience",
    criteria: ["Is a qualified medical doctor",
               "Currently works in clinical practice or medical research",
               "Has at least 10 years of experience in medicine"] },
];

async function savedSearches() {
  const { savedSearches: s } = await chrome.storage.local.get("savedSearches");
  return Array.isArray(s) && s.length ? s : STARTERS;
}

/** Save under a name, replacing the one that has it. */
async function saveSearch({ name, brief, criteria }) {
  const list = (await savedSearches()).filter((s) => s.name.toLowerCase() !== name.toLowerCase());
  await chrome.storage.local.set({ savedSearches:
    [...list, { name, brief, criteria }].sort((a, b) => a.name.localeCompare(b.name)) });
}

async function deleteSearch(name) {
  await chrome.storage.local.set({ savedSearches: (await savedSearches()).filter((s) => s.name !== name) });
}

const filtersReply = async () => ({ ...(await filters()), saved: await savedSearches() });

// --- recent decisions ---------------------------------------------------------------
//
// Why the last few people were taken or turned away, so a checklist can be corrected.
// In session storage: it is in memory only, and gone when the browser closes.

const DECISIONS_KEEP = 20;

async function noteDecision(name, url, r, criteria) {
  const { decisions = [] } = await chrome.storage.session.get("decisions");
  const unmet = r.checks.filter((c) => !c.met && criteria[c.n - 1])
    .map((c) => ({ line: criteria[c.n - 1], evidence: c.evidence }));
  await chrome.storage.session.set({ decisions:
    [{ name, url, verdict: r.verdict, reason: r.reason, unmet }, ...decisions].slice(0, DECISIONS_KEEP) });
}

async function runCriteria() {
  const { runCriteria: c } = await chrome.storage.session.get("runCriteria");
  return Array.isArray(c) && c.length ? c : null;
}

/**
 * Before a run: check there is an AI to ask and criteria to ask it about, interpreting
 * the brief if nobody has yet. { ok, criteria } or { ok: false, error, section }, where
 * `section` is the part of the popup that needs filling in.
 */
async function prepareFilter() {
  const cfg = await ai.getAi();
  if (!ai.aiReady(cfg)) {
    return { ok: false, section: "ai", error: `add a ${ai.providerName(cfg)} API key first` };
  }
  const f = await filters();
  if (f.criteria.length) return { ok: true, criteria: f.criteria };
  if (!f.brief.trim()) {
    return { ok: false, section: "filters", error: "describe who you want to find first" };
  }
  const r = await interpretBrief(f.brief);
  return r.ok ? { ok: true, criteria: r.criteria }
    : { ok: false, section: "filters", error: `the description could not be read (${r.error})` };
}

/**
 * An AI call, made to succeed or to stop trying.
 *
 * A temporary failure -- keys rate limited, a timeout, a 5xx -- is waited out, visibly,
 * up to three times. Anything else pauses the run and says why: there is nothing to
 * fall back on, and nobody should be judged by a guess. Resume asks again. Returns the
 * result, or null if the run was stopped.
 */
async function withAi(call, doing) {
  let tries = 0;
  for (;;) {
    const r = await call();
    if (r.switchedFrom) {
      const name = ai.providerName(await ai.getAi());
      noteEvent(`${name} model ${r.switchedFrom} is no longer available - switched to ${r.model}`);
    }
    if (r.ok) return r;
    if (!(await state()).running) return null;
    if (!r.persistent && tries < 3) {
      tries++;
      await waitFor(r.retryInMs, `AI busy - asking again about ${doing}`);
      if (!(await state()).running) return null;
      continue;
    }
    const why = `the AI is not answering (${r.error}) - check the AI section, then Resume`;
    await pause(true, { event: why, heading: "AI not answering" });
    await bumpStat(why);
    if (!(await waitWhilePaused())) return null;
    tries = 0;
  }
}

async function bumpStat(message) {
  const s = await state();
  await setState({ stats: { ...s.stats, lastError: message } });
}

/**
 * Block while paused. Returns false if the run was stopped, so callers can treat it as
 * "should I still be going?".
 *
 * Polling once a second is not only how it notices Resume: each state() call is a
 * chrome.storage read, and an extension API call resets MV3's idle timer. A pause on a
 * bare setTimeout would let the worker be killed, and the run would be gone, not paused.
 */
async function waitWhilePaused() {
  let announced = null;                     // null | "paused" | "sleeping"
  for (;;) {
    const s = await state();
    if (!s.running) return false;
    // `night`, not `sleep`: that name is the helper this loop waits with, below.
    const night = s.paused ? { asleep: false } : await sleepNow();
    if (!s.paused && !night.asleep) {
      if (announced === "sleeping") noteEvent("Woke up - carrying on with the run");
      if (announced) await setState({ current: null, nextAt: 0 });
      return true;
    }
    const mode = s.paused ? "paused" : "sleeping";
    if (announced !== mode) {
      await setState(mode === "paused"
        ? { current: "Paused", nextAt: 0 }
        : { current: `Sleeping until ${hhmm(night.wakeAt)} New York time`,
            nextAt: Date.now() + night.msLeft });
      if (mode === "sleeping") {
        noteEvent(`Went to sleep for the night - waking at ${hhmm(night.wakeAt)} New York time`);
      }
      announced = mode;
    }
    await sleep(1000);
  }
}

// --- working hours ------------------------------------------------------------
//
// The run sleeps at night, New York time, at hours that differ from night to night: it
// goes to sleep at a random time between 22:00 and midnight and wakes at a random time
// between 05:00 and 07:00. Each night's two times are drawn once and stored, so a
// worker restart does not draw new ones.
//
// Checked where a pause is checked -- before each result page and each lead page -- so
// a run that reaches its bedtime finishes the page it is on and then waits.
//
// Pressing Start (or "Start now" on a sleeping run) during the night skips the rest of
// that night's sleep. The next night is slept as usual.

const ZONE = "America/New_York";
const SLEEP_FROM = 22 * 60, SLEEP_SPREAD = 120;    // bedtime: 22:00 - 24:00
const WAKE_FROM = 5 * 60, WAKE_SPREAD = 120;       // wake-up: 05:00 - 07:00

/** New York wall-clock time and date for `d`. */
function nyClock(d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(d).map((p) => [p.type, p.value]));
  // Some engines write midnight as "24".
  return { date: `${parts.year}-${parts.month}-${parts.day}`,
           h: Number(parts.hour) % 24, m: Number(parts.minute), s: Number(parts.second) };
}

function dayBefore(date) {
  const t = new Date(date + "T12:00:00Z");
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}

/**
 * Which night `d` belongs to -- named by the evening it starts on -- and whether that
 * night's plan has the run asleep at `d`. Pure, given the plan.
 *
 * Returns { night, asleep, msLeft }: msLeft is the time until that night's wake-up.
 */
function sleepAt(d, planFor) {
  const c = nyClock(d);
  const minute = c.h * 60 + c.m;
  // From noon on, the coming night is tonight's; before noon it began yesterday.
  const night = minute >= 12 * 60 ? c.date : dayBefore(c.date);
  const plan = planFor(night);
  const secs = c.s;
  if (minute >= 12 * 60) {
    if (minute < plan.sleep) return { night, asleep: false, msLeft: 0 };
    return { night, asleep: true, msLeft: ((24 * 60 - minute + plan.wake) * 60 - secs) * 1000 };
  }
  if (minute >= plan.wake) return { night, asleep: false, msLeft: 0 };
  return { night, asleep: true, msLeft: ((plan.wake - minute) * 60 - secs) * 1000 };
}

const NIGHTS = "nights";             // { "<evening date>": { sleep, wake } } in minutes
const SKIP = "sleepSkippedNight";    // the night whose sleep a manual Start cancelled

/** Plans for the nights around now, drawing any that do not exist yet. */
async function nightPlans(d = new Date()) {
  const { [NIGHTS]: stored } = await chrome.storage.local.get(NIGHTS);
  const plans = stored || {};
  const today = nyClock(d).date;
  let changed = false;
  for (const night of [dayBefore(today), today]) {
    if (!plans[night]) {
      plans[night] = { sleep: SLEEP_FROM + Math.floor(Math.random() * (SLEEP_SPREAD + 1)),
                       wake: WAKE_FROM + Math.floor(Math.random() * (WAKE_SPREAD + 1)) };
      changed = true;
    }
  }
  // Only recent nights are worth keeping.
  for (const night of Object.keys(plans).sort().slice(0, -7)) { delete plans[night]; changed = true; }
  if (changed) await chrome.storage.local.set({ [NIGHTS]: plans });
  return plans;
}

/** Whether the run should be asleep now, and until when. */
async function sleepNow(d = new Date()) {
  const plans = await nightPlans(d);
  const st = sleepAt(d, (night) => plans[night]);
  if (!st.asleep) return { asleep: false, msLeft: 0 };
  const { [SKIP]: skipped } = await chrome.storage.local.get(SKIP);
  if (skipped === st.night) return { asleep: false, msLeft: 0 };
  return { ...st, wakeAt: plans[st.night].wake };
}

/** Skip the rest of tonight's sleep -- for a Start pressed at night. */
async function skipTonightsSleep() {
  const st = await sleepNow();
  if (st.asleep) await chrome.storage.local.set({ [SKIP]: st.night });
  return st.asleep;
}

const hhmm = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;

/**
 * Sleep somewhere the popup can see.
 *
 * `nextAt` is when the run will act again, so the popup counts down without asking.
 * Every deliberate wait goes through here: a bare sleep shows as a frozen interface,
 * which is indistinguishable from a hang.
 */
async function waitFor(ms, label) {
  const until = Date.now() + ms;
  const patch = { nextAt: until };
  if (label !== undefined) patch.current = label;
  await setState(patch);

  // Chunked rather than one long sleep, for the same reason waitWhilePaused polls: MV3
  // terminates a service worker after ~30s with no extension API activity, and a bare
  // setTimeout is not activity. At a 60-300s pause the worker was being killed mid-wait
  // and taking the run with it, which looks exactly like the run stopping by itself.
  // Each pass reads state, which resets that timer.
  //
  // It also makes Stop responsive: it used to take effect only once the pause had run
  // its course, so stopping during a five-minute wait did nothing for five minutes.
  // Capped at 20s so the worker is always touched well inside MV3's ~30s window, and
  // a fraction of the wait so a short one is still interruptible rather than atomic.
  const step = Math.min(20000, Math.max(200, Math.ceil(ms / 8)));
  while (Date.now() < until) {
    await sleep(Math.min(step, until - Date.now()));
    if (!(await state()).running) break;
  }
  await setState({ nextAt: 0 });
}

/** Navigate the working tab and wait for the load to complete. */
function navigate(tabId, url, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(ok);
    };
    // A new window's blank page can report complete after the navigation has begun.
    const listener = (id, info, tab) => {
      if (id === tabId && info.status === "complete" && tab?.url !== "about:blank") done(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }, () => {
      if (chrome.runtime.lastError) done(false);
    });
    setTimeout(() => done(false), timeoutMs);
  });
}

async function tabUrl(tabId) {
  try { return (await chrome.tabs.get(tabId)).url || ""; } catch { return ""; }
}

/**
 * Message the content script, injecting it if absent -- which it is in any tab opened
 * before the extension was loaded or reloaded.
 */
async function ask(tabId, msg, file) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
      await sleep(600);
      return await chrome.tabs.sendMessage(tabId, msg);
    } catch (e2) {
      return { ok: false, error: `content_script_unreachable: ${String(e2.message || e2)}` };
    }
  }
}

// --- one run, two phases ------------------------------------------------------
//
// Start reads the situation: a search tab captures then enriches, anywhere else with
// leads queued enriches only, neither refuses. The phases stay distinct because they
// cost wildly different amounts -- one page load per ~25 people against one per person.

/**
 * `given` is the tab to start from: a search tab, or null for enrich-only. Left out, it
 * is the active tab -- the popup's Start.
 */
async function runStart(given = undefined) {
  // A second loop beside a live one would drive the same tabs and wipe its results.
  if ((await state()).running) return { ok: false, error: "a run is already going" };
  if ((await getLimit()) === null) return { ok: false, error: NEED_LIMIT };
  // Before anything is reset: a refused start must leave the last run as it was.
  const prepared = await prepareFilter();
  if (!prepared.ok) return prepared;
  // Started by hand at night: the person wants it running now, not at the wake-up.
  if (await skipTonightsSleep()) {
    noteEvent("Start pressed during the night - skipping the rest of tonight's sleep");
  }
  const [tab] = given !== undefined
    ? [given]
    : await chrome.tabs.query({ active: true, currentWindow: true });
  const onSearch = !!(tab && /linkedin\.com\/sales\/search\//.test(tab.url || ""));
  const waiting = (await results.getRun()).pending.length;

  if (!onSearch && !waiting) {
    return { ok: false,
             error: "open a Sales Navigator people search to capture, or capture one " +
                    "first - nothing is waiting to enrich" };
  }

  // A fresh capture is a fresh result set. Resuming an enrich-only run keeps the one
  // that is already half finished, otherwise pressing Start to drain a queue would
  // throw away the people it had already qualified.
  if (onSearch) await results.startRun(tab.url);
  await resetCounts(await resetLeadsSent());

  await setState({
    running: true, phase: onSearch ? "capture" : "enrich",
    tabId: onSearch ? tab.id : null, page: 0,
    current: null, currentName: null, nextAt: 0, stopReason: null, paused: false,
    stats: { streak: 0, lastError: null },
    runCriteria: prepared.criteria, ...(onSearch ? { decisions: [] } : {}),
  });

  noteEvent(onSearch
    ? `Started: capture and read the search at ${tab.url}`
    : `Started: reading the ${waiting} queued lead(s) - no search to capture`);
  noteEvent("Looking for: " + prepared.criteria.map((c, i) => `${i + 1}. ${c}`).join(" "));
  launch(onSearch ? tab : null);
  return { ok: true, phases: onSearch ? "capture + enrich" : "enrich" };
}

// --- surviving a restarted worker -------------------------------------------------
//
// A run lives in this worker's memory, its state in chrome.storage.session. Chrome ends
// the worker when the computer sleeps, on an update, or simply when it chooses to; the
// session storage survives it and the loop does not. The state then said "running"
// forever while nothing ran -- the popup frozen on the search tab's last "scrolling
// (pass N)" for hours, on the same page.
//
// So a worker that finds a run marked running which it did not start itself takes it
// up again: same run, same people seen, the search tab where it was. The alarm is what
// wakes a worker to notice, rather than waiting for someone to open the popup.

const WATCH = "run-watch";
const RESUME_WAIT_MAX_MS = 600000;
let runHere = false;                        // a run was started or taken up by this worker

function launch(searchTab) {
  runHere = true;
  chrome.alarms.create(WATCH, { periodInMinutes: 1 });
  runAll(searchTab).catch(async (e) => {
    await stop(`run failed: ${String(e.message || e)}`);
  });
}

async function resumeOrphan() {
  // Claimed before the first await: a worker woken by the alarm calls this twice at
  // once, from the top level and from the alarm, and only one may take the run up.
  if (runHere) {
    if (!(await state()).running) await chrome.alarms.clear(WATCH);
    return;
  }
  runHere = true;
  const s = await state();
  if (!s.running) { runHere = false; await chrome.alarms.clear(WATCH); return; }

  let tab = null;
  if (s.tabId !== null) {
    try {
      const t = await chrome.tabs.get(s.tabId);
      if (/linkedin\.com\/sales\/search\//.test(t.url || "")) tab = t;
    } catch { /* closed */ }
  }
  const waiting = (await results.getRun()).pending.length;
  if (!tab && (s.phase === "capture" || !waiting)) {
    await stop(`the run was interrupted on search page ${s.page} when the browser restarted ` +
               `the extension, and the search tab is gone - open the search and press Start`);
    return;
  }
  noteEvent(`The browser restarted the extension mid-run - carrying on from ` +
                    (tab ? `search page ${s.page}` : `the ${waiting} queued lead(s)`));
  // The page counter goes up as a page is read; this one is read again, under its number.
  await setState({ page: Math.max(0, s.page - 1), current: null, currentName: null,
                   nextAt: 0, phase: tab ? "capture" : "enrich" });
  // A restart must not cut the pause between pages short: that pacing is what keeps the
  // account's reading looking ordinary. Longer waits are the night's sleep, which the
  // run works out again for itself.
  const left = s.nextAt - Date.now();
  if (left > 0 && left <= RESUME_WAIT_MAX_MS) {
    await waitFor(left);
    if (!(await state()).running) { runHere = false; return; }
  }
  launch(tab);
}

chrome.alarms.onAlarm.addListener((a) => { if (a.name === WATCH) resumeOrphan(); });
resumeOrphan();

async function runAll(searchTab) {
  const cfg = await loadConfig();
  if (searchTab) {
    // Interleaved: read a page, enrich what it produced, then turn the page. Verdicts
    // arrive while the search is still being walked, and stopping early leaves whole
    // pages finished rather than hundreds of half-filled rows.
    const res = await runCapture(cfg, searchTab);
    // The search ran out of pages, as opposed to failing or being stopped: once the
    // queue is drained, this run has seen everything the search held.
    if (res.reason === "complete") await results.markCaptureComplete();
    if (!(await state()).running) {
      const s = await state();
      const queued = (await results.getRun()).pending.length;
      const note = queued
        ? `${queued} lead(s) are still queued - press Start from a non-search tab ` +
          `to enrich them`
        : null;
      // Trailing full stops off before joining, or "...LinkedIn.. 21 lead(s)".
      await bumpStat([s.stopReason, note].filter(Boolean).map((t) => t.replace(/\.+$/, ""))
                       .join(". ") || "stopped");
      return;
    }
    // Anything the per-page passes did not reach.
    await setState({ phase: "enrich", current: null, currentName: null, nextAt: 0 });
    await runEnrich(cfg);
  } else {
    await runEnrich(cfg);
  }
  await finish();
}

/** End of a run that was not stopped by hand. */
async function finish() {
  const s = await state();
  const run = await results.getRun();
  // A stop already said why. Anything else ending here is a finish, with the reason
  // the capture left behind -- or, with none, a search read to the end.
  if (s.running) {
    noteEvent(`${s.stopReason ? "Stopped" : "Finished"}: ${s.stopReason ||
      (run.captureComplete ? "every page of the search captured and every lead read"
                           : "every queued lead read")}` +
      ` - ${results.summarize(run)}`);
  }
  // Told only when the whole search is done: the last page captured and nobody left to
  // read. Not on a stop, a breaker, or a run that ended short of the last page.
  let telegramNote = "";
  // Leads still short of a full batch go out now, before the end-of-run report.
  if (s.running) await flushLeadBatch(s.stopReason ? "run stopped" : "run finished");
  if (s.running && run.captureComplete && !run.pending.length) {
    const c = run.counts;
    const r = await notifyTelegram(finishedMessage({
      captured: c.captured, enriched: c.enriched,
      leads: run.qualified.length, sent: await leadsSent(),
    }), "HTML");
    if (!r.ok && !r.skipped) telegramNote = `. Telegram notification failed: ${r.error}`;
  }
  await results.finishRun(s.stopReason || "finished");
  await setState({ running: false, paused: false, current: null, currentName: null,
                   nextAt: 0 });
  await closeEnrichTab();
  const why = s.stopReason ? `${s.stopReason} - ` : "";
  await bumpStat(`${why}${results.summarize(run)}` +
                 telegramNote);
}

// --- phase 1: capture ---------------------------------------------------------

async function runCapture(cfg, tab) {
  const c = cfg.capture;
  const between = c.between_ms;
  const maxPages = c.max_pages;

  let captured = 0;
  let unreadable = 0;
  let stale = 0;

  while ((await state()).running) {
    if (!(await waitWhilePaused())) return { captured, reason: "stopped" };
    const s = await state();
    const page = s.page + 1;
    await setState({ page, current: `Reading page ${page}` });

    const res = await ask(s.tabId, {
      type: "CAPTURE_PAGE", timeoutMs: c.page_timeout_ms,
      scrollPauseMs: c.scroll_pause_ms, scrollStep: c.scroll_step,
    }, "capture.js");

    if (!res || !res.ok) {
      const err = (res && res.error) || "unknown";
      unreadable += 1;
      await setState({ stats: { ...s.stats, lastError: err } });
      // A search that cannot be read twice running is not going to start working.
      if (unreadable >= 2) {
        await setState({ stopReason:
          `search page ${page} could not be read twice in a row (${err})` +
          (err === "auth_wall" ? " - LinkedIn is asking to sign in" : "") });
        return { captured, reason: err };
      }
      // waitFor, not sleep: the last bare wait long enough for MV3 to end the worker.
      await waitFor(jitter(between[0], between[1]), `retrying page ${page}`);
      continue;
    }

    unreadable = 0;
    const added = await results.addCaptured(res.leads);
    captured += added.added;

    // A page of nobody new, twice running, is the search not moving: the same page read
    // again however Next was pressed. Stop and say so rather than circle on it.
    stale = added.added ? 0 : stale + 1;
    if (stale >= 2) {
      await setState({ stopReason: `search page ${page} showed only people already read ` +
                                   `in this run, twice in a row - the search is not moving on` });
      return { captured, reason: "stuck" };
    }

    const st = await state();
    // A page that yields fewer than it said it held means the list did not finish
    // mounting. Surface it rather than silently banking 19 of 25.
    const thin = res.short
      ? `Page ${page}: ${res.leads.length} of ${res.target} leads after `
        + `${res.scroll_passes} scroll passes`
        + (res.at_bottom ? " (reached the bottom)" : " (did not reach the bottom)")
      : (res.has_next && !res.target && res.leads.length < 10
          ? `Page ${page}: ${res.leads.length} leads after ${res.scroll_passes} scroll `
            + `passes (${res.cards_before_scroll} were loaded before scrolling)`
          : null);
    await setState({ stats: { ...st.stats,
                              lastError: thin || st.stats.lastError } });

    // Enrich this page before moving on. Bounded by what the page produced, so the two
    // stages stay in step instead of one racing ahead.
    if (added.pending && (await state()).running) {
      await setState({ phase: "enrich" });
      await runEnrich(cfg, added.pending);
      await setState({ phase: "capture" });
      if (!(await state()).running) return { captured, reason: "stopped" };
    }

    if (!res.has_next) {
      noteEvent(`Last page of the search reached (page ${page})`);
      return { captured, reason: "complete" };
    }
    if (maxPages && page >= maxPages) {
      await setState({ stopReason: `page limit reached (${maxPages})` });
      return { captured, reason: "page limit" };
    }
    if (!(await state()).running) break;

    await waitFor(jitter(between[0], between[1]), `page ${page} done`);

    try {
      const t = await chrome.tabs.get(s.tabId);
      await chrome.windows.update(t.windowId, { focused: true });
      await chrome.tabs.update(s.tabId, { active: true });
      await waitFor(c.settle_ms, "focusing the search");
    } catch { /* tab went away; the ask below will report it */ }

    const nav = await ask(s.tabId, { type: "CAPTURE_NEXT", timeoutMs: c.page_timeout_ms },
                          "capture.js");
    if (!nav || !nav.ok) {
      await setState({ stopReason: `the Next button on search page ${page} could not be ` +
                                   `pressed (${(nav && nav.error) || "no answer from the page"})` });
      return { captured, reason: "no next button" };
    }
    await waitFor(c.settle_ms, `opening page ${page + 1}`);
  }

  return { captured, reason: "stopped" };
}

// --- phase 2: enrich ----------------------------------------------------------

/**
 * Enrichment's own window, kept focused.
 *
 * Focused is not a preference. Chrome defers rendering and throttles timers in
 * unfocused windows, and a lead page is an SPA that paints well after load -- in the
 * background it frequently never paints at all, and the scraper reads an empty
 * document. Setting focused:false here quietly reintroduced exactly that.
 *
 * It is a separate window rather than a tab so it does not take over the one the search
 * is in, but it does take focus while a run is going.
 */
async function enrichTab() {
  const { enrichTabId } = await chrome.storage.session.get(["enrichTabId"]);
  if (enrichTabId !== undefined && enrichTabId !== null) {
    try {
      const t = await chrome.tabs.get(enrichTabId);
      if (!t.active) await chrome.tabs.update(enrichTabId, { active: true });
      // Re-focus every time: the search tab takes focus back between pages when the
      // two stages interleave, and an unfocused lead page will not render.
      await chrome.windows.update(t.windowId, { focused: true });
      return enrichTabId;
    } catch { /* closed; make a new one */ }
  }
  const win = await chrome.windows.create({
    url: "about:blank", focused: true, width: 1100, height: 900,
  });
  await chrome.storage.session.set({ enrichTabId: win.tabs[0].id });
  return win.tabs[0].id;
}

async function closeEnrichTab() {
  const { enrichTabId } = await chrome.storage.session.get(["enrichTabId"]);
  if (enrichTabId === undefined || enrichTabId === null) return;
  try { await chrome.tabs.remove(enrichTabId); } catch { /* already closed */ }
  await chrome.storage.session.set({ enrichTabId: null });
}

async function tabExists(tabId) {
  try { await chrome.tabs.get(tabId); return true; } catch { return false; }
}

async function enrichOne(tabId, lead, c) {
  const url = "https://www.linkedin.com" + lead.lead_url;
  const loaded = await navigate(tabId, url, c.page_timeout_ms);
  const landed = await tabUrl(tabId);

  // The reading window was closed under the run: not LinkedIn failing, and not this
  // lead's fault. `retry` sends it round again in a new window, off the breaker's count.
  if (!loaded && !(await tabExists(tabId))) {
    return { ok: false, retry: true, error: "reading_window_closed" };
  }
  if (!loaded) {
    return { ok: false, error: `page_load_timeout [${landed.slice(0, 70)}]` };
  }
  // A redirect off /sales/lead/ means LinkedIn refused -- a login wall, most often.
  // The content script does not run there, so name it rather than blaming injection.
  if (landed && !/linkedin\.com\/sales\/lead\//i.test(landed)) {
    return { ok: false, error: `redirected_away [${landed.slice(0, 70)}]` };
  }

  await waitFor(c.settle_ms, undefined);
  await setState({ current: "reading the profile" });
  const data = await ask(tabId, { type: "READ_LEAD", timeoutMs: c.page_timeout_ms,
                                  scrollPauseMs: c.scroll_pause_ms }, "lead.js");
  if (!data) return { ok: false, error: "no_response" };
  return data;
}

async function runEnrich(cfg, limit = 0) {
  const c = cfg.enrich;
  const between = c.between_ms;
  const breaker = c.failure_breaker;
  const criteria = await runCriteria();
  if (!criteria) return stop("the run's criteria were lost - press Start again");
  let done = 0;
  let closedInARow = 0;

  while ((await state()).running) {
    if (limit && done >= limit) return;        // this page's worth is finished

    const batch = await results.takePending(limit ? limit - done : 25);
    if (!batch.length) {
      if (limit) return;
      return;                                  // the queue is empty; runAll finishes up
    }

    for (let i = 0; i < batch.length; i++) {
      const lead = batch[i];
      // Before the page load, not after: pausing should stop the next visit happening,
      // not interrupt one that is already open.
      // Leaving early is safe: a lead stays on the queue until recordResult takes it
      // off, so whatever this batch did not reach is still waiting.
      if (!(await waitWhilePaused())) return;
      if (!(await state()).running) return;
      await setState({ current: lead.lead_id, currentName: lead.full_name || null });

      // Looked up for every lead, not once a batch: a window closed mid-batch used to
      // send the rest of the batch to a tab that no longer existed, three instant
      // "page_load_timeout []" failures, and the breaker blaming the sign-in.
      const tabId = await enrichTab();
      const data = await enrichOne(tabId, lead, c);

      if (data.retry) {
        closedInARow++;
        if (closedInARow >= 3) {
          return stop("the reading window was closed 3 times in a row - leave the " +
                      "LinkedIn Harvester window open while a run is going");
        }
        noteEvent("The reading window was closed - opened a new one and trying " +
                  `${lead.full_name || "the same lead"} again`);
        i--;                                    // same lead, new window
        continue;
      }
      closedInARow = 0;
      done++;

      // The AI decides, from the card fields plus whatever the lead page added.
      let verdict = null;
      if (data.ok) {
        // Card values stand in where the lead page came back empty.
        const profile = { ...lead, ...data, full_name: data.full_name || lead.full_name,
                          title: data.title || lead.title,
                          company: data.company || lead.company };
        const r = await withAi(() => ai.judgeProfile(profile, criteria),
                               lead.full_name || "the profile");
        // Stopped while waiting for the AI. The lead was never recorded, so it is still on
        // the queue for the next Start.
        if (!r) return;
        verdict = r.verdict;
        await noteDecision(profile.full_name || "(no name)", results.urlFor(profile), r, criteria);
      }
      // A YES is checked against the history by URL. Someone new goes to the download
      // list and to Telegram, and counts towards the limit; someone found before is left
      // out of all three. The history records it either way.
      let found = null, seenBefore = null;
      if (verdict === "YES") {
        found = { url: results.urlFor({ ...lead, ...data }),
                  name: data.full_name || lead.full_name || null,
                  title: data.title || lead.title || null };
        seenBefore = await history.historyEntry(found.url);
      }
      await results.recordResult(lead, data, verdict);
      if (found) {
        await history.recordLead(found);
        if (!seenBefore) {
          await history.addToDownload(found);
          queueLead(found);                     // not awaited: sending must not hold up the run
          const reached = await countLead();
          if (reached) {
            await pause(true, { event: `limit of ${reached} new leads reached - set a new ` +
                                       "limit to resume", heading: "limit reached" });
          } else if ((await state()).paused) {
            flushLeadBatch("paused");           // read while the pause was pressed
          }
        }
      }

      const s = await state();
      const streak = data.ok ? 0 : s.stats.streak + 1;
      await setState({
        current: null,
        currentName: null,
        stats: { ...s.stats, streak,
                 lastError: data.ok ? s.stats.lastError : data.error },
      });

      // THE BREAKER. A dead session fails every page; without this the run would keep
      // opening lead pages into a login wall for as long as it was left alone.
      if (streak >= breaker) {
        return stop(`stopped after ${streak} consecutive failures - last: ` +
                    `${data.error}. Check you are still signed in to LinkedIn.`);
      }
      const counts = (await results.getRun()).counts;
      // The list is the point: once it is long enough, opening more profiles buys
      // nothing and costs the same exposure as the ones that did.
      if (c.yes_cap && counts.yes >= c.yes_cap) {
        return stop(`target reached - ${counts.yes} qualified`);
      }
      if (c.session_cap && counts.enriched >= c.session_cap) {
        return stop(`session limit reached (${c.session_cap}) - press Start again ` +
                    `to continue`);
      }
      if (!(await state()).running) return;

      await waitFor(jitter(between[0], between[1]), null);
    }
  }
}

// --- Telegram commands ------------------------------------------------------------

/** A tab that has finished loading `url`, in a window of its own if there is none. */
async function openTab(url, timeoutMs) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: "about:blank", active: true });
  } catch {
    tab = (await chrome.windows.create({ url: "about:blank", focused: true })).tabs[0];
  }
  const loaded = await navigate(tab.id, url, timeoutMs);
  try {
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* the window is gone; tabs.get below reports it */ }
  return { loaded, tab: await chrome.tabs.get(tab.id) };
}

/**
 * /start from Telegram, where there is no active tab to read the situation from.
 *
 * With a search URL: opens it and captures. Without one: carries on with the queue if
 * leads are waiting, otherwise opens the last run's search again. That starts from its
 * first page; the history keeps people found before out of the download and Telegram.
 */
async function remoteStart(arg) {
  if ((await state()).running) return { ok: false, error: "a run is already going" };
  // Here as well as in runStart: a refused start must not open the search first.
  if ((await getLimit()) === null) return { ok: false, error: NEED_LIMIT };
  const prepared = await prepareFilter();
  if (!prepared.ok) return prepared;
  const SEARCH = /^https:\/\/www\.linkedin\.com\/sales\/search\//i;
  const run = await results.getRun();
  if (arg && !SEARCH.test(arg)) {
    return { ok: false, error: "that is not a Sales Navigator search URL " +
                               "(https://www.linkedin.com/sales/search/...)" };
  }
  if (!arg && run.pending.length) return runStart(null);
  const url = arg || run.query;
  if (!url || !SEARCH.test(url)) {
    return { ok: false, error: "nothing is queued and there is no earlier search - " +
                               "send /start followed by a search URL" };
  }
  const cfg = await loadConfig();
  const { loaded, tab } = await openTab(url, cfg.capture.page_timeout_ms);
  if (!loaded || !SEARCH.test(tab.url || "")) {
    return { ok: false, error: `the search did not open (${(tab.url || "no page").slice(0, 80)}) - ` +
                               "check you are signed in to LinkedIn" };
  }
  await sleep(cfg.capture.settle_ms);
  return runStart(tab);
}

const HELP = [
  "/status - what this copy is doing",
  "/start - carry on with the queue, or reopen the last search",
  "/start &lt;search URL&gt; - capture that search",
  "/pause, /resume - hold the run and carry on",
  "/limit 30 - pause after 30 new leads (0 = no limit); /limit alone shows it",
  "/wake - skip the rest of tonight's sleep",
  "/stop - end the run",
  "Add @bot_name (/stop@my_bot) to reach one copy in a group.",
].join("\n");

const LIMIT_HINT = " - send /limit 30, or /limit 0 for no limit";

function limitText(p) {
  if (p.limit === null) return "no limit set";
  if (p.limit === 0) return "no limit";
  return `limit ${p.limit}, ${p.left} left`;
}

/** /limit: show it, or set it. Empty is not a value here: that is what showing is for. */
async function limitCommand(arg) {
  if (arg) {
    const limit = parseLimit(arg);
    if (limit === undefined || limit === null) {
      return "Send a whole number, like /limit 30, or /limit 0 for no limit.";
    }
    await setLimit(limit);
  }
  const text = limitText(await leadProgress(await leadsSent()));
  const paused = (await state()).paused;
  return `${text[0].toUpperCase()}${text.slice(1)}.` +
         (arg && paused ? " Send /resume to carry on." : "");
}

/** The /status reply, from the same snapshot the popup shows. */
async function statusText() {
  const s = await snapshot();
  const esc = escapeHtml;
  const c = s.counts || {};
  const sleeping = /^Sleeping until/.test(s.current || "");
  const where = !s.running ? (s.finishedAt ? "finished" : "idle")
    : s.paused ? `paused (${s.phase || "run"})`
    : sleeping ? "asleep for the night" : `running - ${s.phase || "starting"}`;
  const lines = [`v${esc(s.version)} - <b>${esc(where)}</b>`];
  if (s.running) {
    const now = s.currentName || s.current;
    const left = s.nextAt ? Math.max(0, Math.round((s.nextAt - Date.now()) / 1000)) : 0;
    if (now || left) lines.push(`Now: ${esc(now || "waiting")}${left ? `, next in ${left}s` : ""}`);
    if (s.page) lines.push(`Search page: ${s.page}`);
  }
  lines.push(`Captured ${c.captured || 0} · waiting ${s.pending || 0} · enriched ` +
             `${c.enriched || 0} · failed ${c.failed || 0}`);
  lines.push(`YES ${c.yes || 0} · NO ${c.no || 0}`);
  lines.push(`Leads: ${s.leads.sent} sent · ${s.leads.notSent} found, not sent · ${limitText(s.leads)}`);
  const a = await ai.getAi();
  // A run's criteria are the ones frozen at its Start; between runs, the popup's.
  const criteria = (s.running && await runCriteria()) || (await filters()).criteria;
  lines.push("Looking for: " + (criteria.length
    ? esc(criteria.map((c, i) => `${i + 1}. ${c}`).join(" ")) : "not set yet"));
  lines.push(`AI: ${esc(ai.activeModel(a))} - ${esc(await ai.aiSummary(a))}`);
  const why = s.stopReason || (s.stats && s.stats.lastError);
  if (why) lines.push(`Last: ${esc(why)}`);
  return lines.join("\n");
}

async function handleCommand(cmd, arg, { addressed }) {
  if (cmd === "status") return statusText();
  if (cmd === "start") {
    const r = await remoteStart(arg);
    if (r.ok) return `Started: ${escapeHtml(r.phases)}.`;
    return `Not started: ${escapeHtml(r.error)}${r.error === NEED_LIMIT ? LIMIT_HINT : ""}.`;
  }
  if (cmd === "stop") {
    if (!(await state()).running) return "Nothing is running.";
    await stop(null);
    return "Stopped.";
  }
  if (cmd === "pause" || cmd === "resume") {
    const s = await state();
    if (!s.running) return "Nothing is running.";
    if (s.paused === (cmd === "pause")) return cmd === "pause" ? "Already paused." : "Not paused.";
    const r = await pause(cmd === "pause");
    if (!r.ok) return `Not resumed: ${escapeHtml(r.error)}${LIMIT_HINT}.`;
    return cmd === "pause" ? "Paused." : "Resumed.";
  }
  if (cmd === "limit") return limitCommand(arg);
  if (cmd === "wake") {
    return (await skipTonightsSleep())
      ? (noteEvent("/wake sent - skipping the rest of tonight's sleep"), "Skipping the rest of tonight's sleep.")
      : "Not asleep.";
  }
  if (cmd === "help" || cmd === "commands") return HELP;
  // A bare unknown command in a group may be another bot's; one addressed here is ours.
  return addressed ? `Unknown command. ${HELP}` : null;
}

const TG_POLL = "telegram-poll";
chrome.alarms.create(TG_POLL, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === TG_POLL) pollCommands(handleCommand); });
// Commands switched on, or the bot changed: start listening now rather than at the alarm.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.telegram) pollCommands(handleCommand);
});
pollCommands(handleCommand);

// --- stop ---------------------------------------------------------------------

async function stop(reason) {
  noteEvent(`Stopped: ${reason || "Stop pressed"}`);
  await setState({ running: false, paused: false, current: null, currentName: null,
                   nextAt: 0, stopReason: reason || "stopped by the user" });
  await results.finishRun(reason || "stopped by the user");
  await closeEnrichTab();
  if (reason) await bumpStat(reason);
  flushLeadBatch("run stopped");            // not awaited: Stop answers the popup at once
}

/**
 * Clear this run's results. Refuses mid-run, or the loop would write into what it just
 * cleared. Settings survive: having to retype them is not "clearing".
 */
async function clearRun() {
  if ((await state()).running) return { ok: false, error: "stop the run first" };
  await results.clearRun();
  await resetCounts(await resetLeadsSent());
  await chrome.storage.session.clear();
  await setState({
    stats: { streak: 0, lastError: "cleared" },
  });
  return { ok: true };
}

// --- what the popup asks for --------------------------------------------------

async function snapshot() {
  const [s, run, toDownload] = await Promise.all([
    state(), results.getRun(), history.downloadList()]);
  return {
    ...s,
    downloads: toDownload.length,
    version: VERSION,
    decisions: (await chrome.storage.session.get("decisions")).decisions || [],
    counts: run.counts,
    pending: run.pending.length,
    qualified: run.qualified.length,
    finishedAt: run.finishedAt,
    summary: results.summarize(run),
    leads: await leadProgress(await leadsSent()),
  };
}

/**
 * Pause leaves everything standing and the loop waits; only Stop ends a run. Leads short
 * of a full batch go out on a pause, ahead of the event saying so. Resuming needs a limit.
 */
async function pause(on, { event = "Pause pressed", heading = "paused" } = {}) {
  const s = await state();
  if (!s.running) return { ok: false, error: "nothing is running" };
  if (!on && (await getLimit()) === null) return { ok: false, error: NEED_LIMIT };
  await setState({ paused: !!on });
  if (on) flushLeadBatch(heading);          // not awaited: Pause answers the popup at once
  noteEvent(on ? `Paused - ${event}` : "Resumed - Resume pressed");
  return { ok: true, paused: !!on };
}

/** The popup's box. Emptying it during a run keeps the limit, so a run always has one. */
async function saveLimit(raw) {
  const limit = parseLimit(raw);
  if (limit === undefined || (limit === null && (await state()).running)) return;
  await setLimit(limit);
}

// Versions up to 2.8.0 could send leads to a relay server. Move whatever was still queued
// for it to the download list, and drop its stored settings, id and alarms.
(async () => {
  await history.seedHistory((await results.getRun()).qualified);
  await history.adoptRelayLeads();
  // Mid-run, the run's own next save drops its log.
  if (!(await state()).running) await results.dropOldLogs();
  for (const a of ["relay-check", "relay-heartbeat", "outbox-retry"]) await chrome.alarms.clear(a);
})();

async function settingsReply() {
  return { name: await getName(), telegram: await getTelegram(),
           telegramStatus: await telegramStatus(), poll: await pollStatus(),
           pollNote: await pollNote() };
}

const MESSAGES = new Set(["STATE", "START", "STOP", "PAUSE", "RESUME", "CLEAR",
                          "DOWNLOAD", "HISTORY_TEXT", "WAKE",
                          "GET_FILTERS", "SET_FILTERS", "SET_BRIEF", "SAVE_SEARCH", "DELETE_SEARCH",
                          "GET_SETTINGS", "SET_SETTINGS", "TEST_TELEGRAM",
                          "GET_AI", "SET_AI", "AI_CHECK", "SET_LIMIT",
                          "PROGRESS"]);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!MESSAGES.has(msg?.type)) return false;
  (async () => {
    if (msg.type === "START") {
      const r = await runStart();
      sendResponse({ ...(await snapshot()), startError: r.ok ? null : r.error,
                     startSection: r.section || null });
    } else if (msg.type === "SET_LIMIT") {
      await saveLimit(msg.limit);
      sendResponse(await snapshot());
    } else if (msg.type === "STOP") {
      await stop(null);
      sendResponse(await snapshot());
    } else if (msg.type === "WAKE") {
      // "Start now" on a sleeping run: skip the rest of tonight's sleep. The run's own
      // wait notices within a second.
      if (await skipTonightsSleep()) {
        noteEvent("Start now pressed - skipping the rest of tonight's sleep");
      }
      sendResponse(await snapshot());
    } else if (msg.type === "PAUSE" || msg.type === "RESUME") {
      const r = await pause(msg.type === "PAUSE");
      sendResponse({ ...(await snapshot()), startError: r.ok ? null : r.error });
    } else if (msg.type === "CLEAR") {
      sendResponse(await clearRun());
    } else if (msg.type === "DOWNLOAD") {
      // What is new since the last download; saving it starts the next list afresh.
      const list = await history.downloadList();
      const r = await results.downloadTxt(list);
      if (r.ok) await history.downloaded(list.map((l) => l.url));
      sendResponse(r);
    } else if (msg.type === "HISTORY_TEXT") {
      sendResponse(await history.historyText());
    } else if (msg.type === "GET_FILTERS") {
      sendResponse(await filtersReply());
    } else if (msg.type === "SET_FILTERS") {
      await saveFilters(msg.filters || {});
      sendResponse(await filtersReply());
    } else if (msg.type === "SAVE_SEARCH") {
      const name = String(msg.name || "").trim().slice(0, 40);
      const f = await saveFilters(msg.filters || {});
      if (name && (f.brief || f.criteria.length)) await saveSearch({ name, ...f });
      sendResponse(await filtersReply());
    } else if (msg.type === "DELETE_SEARCH") {
      await deleteSearch(msg.name);
      sendResponse(await filtersReply());
    } else if (msg.type === "SET_BRIEF") {
      const brief = String(msg.brief || "").trim();
      await saveFilters({ brief, criteria: (await filters()).criteria });
      const r = await interpretBrief(brief);
      sendResponse({ ...(await filtersReply()), briefError: r.ok ? null : r.error });
    } else if (msg.type === "GET_SETTINGS") {
      sendResponse(await settingsReply());
    } else if (msg.type === "SET_SETTINGS") {
      if (msg.name !== undefined) await setName(msg.name);
      if (msg.telegram) await setTelegram(msg.telegram);
      sendResponse(await settingsReply());
    } else if (msg.type === "TEST_TELEGRAM") {
      sendResponse(await notifyTelegram(`${await getName()}: test message - ` +
                                        "notifications reach this chat."));
    } else if (msg.type === "GET_AI" || msg.type === "SET_AI") {
      const a = msg.type === "SET_AI" ? await ai.setAi(msg.ai || {}) : await ai.getAi();
      sendResponse({ ...a, summary: await ai.aiSummary(a) });
    } else if (msg.type === "AI_CHECK") {
      const r = await ai.checkKeys();
      sendResponse({ ...r, ai: { ...r.ai, summary: await ai.aiSummary(r.ai) } });
    } else if (msg.type === "PROGRESS") {
      // From a content script, mid-read, while this worker is blocked awaiting its
      // reply. Only honoured during a live run: a stale tab reporting after a stop
      // would otherwise leave the popup counting down to something that is not coming.
      const s = await state();
      if (s.running && !s.paused) {
        await setState({ nextAt: msg.nextAt || 0, current: msg.label || s.current });
      }
      sendResponse({ ok: true });
    } else {
      sendResponse(await snapshot());
    }
  })();
  return true;
});
