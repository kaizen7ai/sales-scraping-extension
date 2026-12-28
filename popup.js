/**
 * The popup: say who to find, start a run, watch it, take the file.
 *
 * Everything it shows comes from the service worker over chrome.runtime messaging --
 * the popup makes no network call itself; Telegram is the worker's to talk to. The
 * polling below is a message to a worker in the same browser, which is why it can
 * afford to be frequent while a run is going.
 */

const $ = (id) => document.getElementById(id);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

/** A section header's summary pill. `tone` is "on", "wait" or nothing. */
function badge(id, text, tone = "") {
  $(id).textContent = text;
  $(id).title = text;
  $(id).className = "badge" + (tone ? " " + tone : "");
}

// Which sections were left open, so the popup reopens as it was. A convenience: with
// storage blocked, every section simply starts closed.
const OPEN = "openSections";
try {
  const open = JSON.parse(localStorage.getItem(OPEN) || "[]");
  for (const d of document.querySelectorAll("details[data-section]")) {
    d.open = open.includes(d.dataset.section);
    d.addEventListener("toggle", () => {
      try {
        const now = [...document.querySelectorAll("details[data-section]")]
          .filter((x) => x.open).map((x) => x.dataset.section);
        localStorage.setItem(OPEN, JSON.stringify(now));
      } catch { /* not remembered */ }
    });
  }
} catch { /* not remembered */ }

let running = false;
let paused = false;
let qualified = 0;
let sleeping = false;

let last = null;          // the most recent state, for the local ticker

/** Seconds until the run acts again, or 0 when it is not waiting on a clock. */
function secondsLeft(nextAt) {
  if (!nextAt) return 0;
  return Math.max(0, Math.ceil((nextAt - Date.now()) / 1000));
}

/**
 * The status line: what the run is doing, and how long until the next thing.
 *
 * Driven from the stored state rather than recomputed by the worker, so it can tick
 * every second while the worker is polled every two -- and a 20s pause between result
 * pages reads as a countdown rather than a frozen interface.
 *
 * Note what it cannot count down: the scroll pauses inside capture.js and the lazy-load
 * scroll inside lead.js are the content scripts' own, and the worker is simply blocked
 * waiting for a reply. Those show as "reading page 3" and "reading the profile" with no
 * number, which is honest -- a made-up countdown would be worse than none.
 */
function statusLine(s) {
  // Idle with leads still queued is the state after an interrupted run. Saying so is
  // the difference between "it broke" and "press Start".
  if (s && !s.running && s.pending) return `${s.pending} queued - press Start to carry on`;
  if (!s || !s.running) return (s && s.summary) || "";
  if (s.paused) return "paused - will resume where it stopped";

  const left = secondsLeft(s.nextAt);
  const doing = s.currentName || s.current || "";
  if (!left) return doing;
  // Hours for the night's sleep; seconds read fine for everything shorter.
  const when = left >= 3600
    ? `${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m`
    : left >= 600 ? `${Math.floor(left / 60)}m` : `${left}s`;
  return doing ? `${doing} - next in ${when}` : `next in ${when}`;
}

async function refresh() {
  let s;
  try {
    s = await chrome.runtime.sendMessage({ type: "STATE" });
  } catch {
    // The worker is asleep and the message woke nothing; the next tick will get it.
    return;
  }
  if (!s) return;

  running = !!s.running;
  paused = !!s.paused;
  qualified = s.qualified || 0;

  last = s;
  $("runDot").className = "dot" + (running ? (paused ? "" : " on") : "");
  $("phase").textContent = !running
    ? (s.finishedAt ? "Finished" : "Idle")
    : (paused ? `${cap(s.phase || "run")} — paused` : cap(s.phase || "running"));
  $("session").textContent = statusLine(s);

  const c = s.counts || {};
  $("captured").textContent = c.captured ?? "–";
  $("waiting").textContent = s.pending ?? "–";
  $("yes").textContent = c.yes ?? "–";
  // The rest of the numbers, once there are any.
  $("detail").textContent = c.captured
    ? [`${c.enriched} read`, `${c.no} rejected`, c.failed && `${c.failed} failed`]
        .filter(Boolean).join(" · ")
    : "";
  showLeads(s.leads);
  showDecisions(s.decisions || []);

  // Three states, two buttons: Start alone, or Pause/Resume beside Stop.
  // A run asleep for the night offers to start now instead of to pause.
  sleeping = running && !paused && /^Sleeping until/.test(s.current || "");
  $("runBtn").textContent = !running ? "Start" : sleeping ? "Start now" : (paused ? "Resume" : "Pause");
  $("runBtn").className = !running || sleeping ? "" : (paused ? "" : "pause");
  $("stopBtn").hidden = !running;

  // New since the last download, without repeats of anyone in the history.
  const fresh = s.downloads || 0;
  $("dlBtn").disabled = fresh === 0;
  $("dlBtn").textContent = fresh ? `Download links (${fresh})` : "Download links";

  $("ver").textContent = "v" + (s.version || chrome.runtime.getManifest().version);
  if (s.stats && s.stats.lastError) $("err").textContent = cap(s.stats.lastError);
}

let decShown = null;

/** The last people judged, newest first: the verdict, and which lines were not met. */
function showDecisions(list) {
  const key = JSON.stringify(list);
  if (key === decShown) return;             // unchanged: leave it, so it can be read
  decShown = key;
  badge("decBadge", list.length ? String(list.length) : "None yet");
  const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, textContent: text });
  $("decList").replaceChildren(...(list.length ? list.map((d) => {
    const row = el("div", "dec", "");
    const link = Object.assign(el("a", "", d.name), { href: d.url, target: "_blank", rel: "noreferrer" });
    row.append(el("span", d.verdict === "YES" ? "v yes" : "v", d.verdict), link);
    if (d.unmet.length) for (const u of d.unmet) row.append(el("div", "", `✗ ${u.line}: ${u.evidence}`));
    else row.append(el("div", "muted", d.reason));
    return row;
  }) : [el("div", "group muted", "The last 20 people checked appear here, with the reason. Cleared when the browser closes.")]));
}

function showLeads(l) {
  if (!l) return;
  $("leadsSent").textContent = l.sent;
  // Only a real limit has a number left; the box already shows "none" and "not set".
  $("leadsLeft").textContent = l.limit > 0 ? `· ${l.left} left` : "";
  if (document.activeElement !== $("leadLimit")) $("leadLimit").value = l.limit ?? "";
}

const saveLimit = () =>
  chrome.runtime.sendMessage({ type: "SET_LIMIT", limit: $("leadLimit").value });

$("leadLimit").addEventListener("change", () => saveLimit().then((s) => s && showLeads(s.leads)));

$("runBtn").addEventListener("click", async () => {
  $("err").textContent = "";
  const type = !running ? "START" : sleeping ? "WAKE" : (paused ? "RESUME" : "PAUSE");
  // Saved first: a limit typed just before the click has not fired "change" yet.
  if (type === "START" || type === "RESUME") await saveLimit();
  if (type === "START") {
    const f = await saveFilters();
    if (f && f.brief && !f.criteria.length) $("err").textContent = "Reading your description...";
  }
  $("runBtn").disabled = true;
  const r = await chrome.runtime.sendMessage({ type }).finally(() => { $("runBtn").disabled = false; });
  if (type === "START") {
    // Start may have made the checklist: show what the run is using.
    $("err").textContent = "";
    chrome.runtime.sendMessage({ type: "GET_FILTERS" }).then((f) => { if (f) showFilters(f); });
  }
  if (r && r.startError) {
    $("err").textContent = cap(r.startError);
    if (r.leads && r.leads.limit === null) $("leadLimit").focus();
    if (r.startSection) document.querySelector(`details[data-section="${r.startSection}"]`).open = true;
  }
  setTimeout(refresh, 300);
});

// Stop ends the run: the leads it had not reached go back on the queue, so pressing
// Start again picks them up rather than losing them.
$("stopBtn").addEventListener("click", () => {
  $("err").textContent = "";
  chrome.runtime.sendMessage({ type: "STOP" }).then(() => setTimeout(refresh, 300));
});

$("dlBtn").addEventListener("click", async () => {
  $("err").textContent = "";
  const r = await chrome.runtime.sendMessage({ type: "DOWNLOAD" });
  $("err").textContent = r && r.ok
    ? `Saved ${r.filename} — ${r.count} URL(s).`
    : cap((r && r.error) || "Download failed");
});

// Saved from here, not by the worker: the history only grows, and the popup can make a
// Blob URL, which has no size limit worth worrying about.
$("histBtn").addEventListener("click", async () => {
  $("err").textContent = "";
  const r = await chrome.runtime.sendMessage({ type: "HISTORY_TEXT" });
  if (!r || !r.ok) {
    $("err").textContent = cap((r && r.error) || "Could not read the history");
    return;
  }
  const url = URL.createObjectURL(new Blob([r.text], { type: "text/plain" }));
  try {
    await chrome.downloads.download({ url, filename: "history.txt", saveAs: false });
    $("err").textContent = `Saved history.txt — ${r.count} lead(s).`;
  } catch (e) {
    $("err").textContent = cap(String((e && e.message) || e));
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
});

// --- who to find ------------------------------------------------------------------

/** The checklist box as a list: one per line, blanks and "1." numbering dropped. */
const criteriaOf = (text) => String(text || "").split(/\r?\n/)
  .map((l) => l.replace(/^\s*\d+[.)]\s+/, "").trim()).filter(Boolean);

let saved = [];

/** The list of saved searches, on the one whose text is in the boxes, if any is. */
function showSaved(f) {
  saved = f.saved || [];
  const same = saved.find((s) => s.brief === f.brief && s.criteria.join("\n") === f.criteria.join("\n"));
  $("savedPick").replaceChildren(// Every reply has a list. Without one the worker is older than this popup.
                                 new Option(f.saved ? "Choose..." : "Reload the extension to see these", ""),
                                 ...saved.map((s) => new Option(s.name, s.name)));
  $("savedPick").value = same ? same.name : "";
  if (same && document.activeElement !== $("saveName")) $("saveName").value = same.name;
  $("delBtn").hidden = !same;
}

function showFilters(f) {
  showSaved(f);
  // Not while being typed in: a save from elsewhere would wipe what is half written.
  if (document.activeElement !== $("fBrief")) $("fBrief").value = f.brief;
  if (document.activeElement !== $("fCriteria")) $("fCriteria").value = f.criteria.join("\n");
  const n = f.criteria.length;
  badge("filtersBadge", n ? `${n} requirement${n === 1 ? "" : "s"}` : f.brief ? "No checklist yet" : "Not set",
        n ? "on" : "wait");
}

async function saveFilters() {
  const f = await chrome.runtime.sendMessage({ type: "SET_FILTERS", filters: {
    brief: $("fBrief").value.trim(), criteria: criteriaOf($("fCriteria").value) } });
  if (f) showFilters(f);
  return f;
}

$("fCriteria").addEventListener("change", saveFilters);

$("savedPick").addEventListener("change", () => {
  disarmDelete();
  const s = saved.find((x) => x.name === $("savedPick").value);
  if (!s) return;
  $("fBrief").value = s.brief;
  $("fCriteria").value = s.criteria.join("\n");
  $("briefStatus").textContent = "";
  saveFilters();
});

$("saveBtn").addEventListener("click", async () => {
  const name = $("saveName").value.trim();
  const filters = { brief: $("fBrief").value.trim(), criteria: criteriaOf($("fCriteria").value) };
  if (!name || !(filters.brief || filters.criteria.length)) {
    $("briefStatus").textContent = name ? "Describe the person first." : "Give the search a name first.";
    return;
  }
  const f = await chrome.runtime.sendMessage({ type: "SAVE_SEARCH", name, filters });
  if (f) { showFilters(f); $("briefStatus").textContent = `Saved as "${name}".`; }
});

// Two presses, like Clear results.
let deleteArmed = null;

function disarmDelete() {
  clearTimeout(deleteArmed);
  deleteArmed = null;
  $("delBtn").textContent = "Delete";
}

$("delBtn").addEventListener("click", async () => {
  if (!deleteArmed) {
    deleteArmed = setTimeout(disarmDelete, 4000);
    $("delBtn").textContent = "Sure?";
    return;
  }
  disarmDelete();
  const name = $("savedPick").value;
  const f = await chrome.runtime.sendMessage({ type: "DELETE_SEARCH", name });
  if (f) { showFilters(f); $("briefStatus").textContent = `Deleted "${name}". Press Save to bring it back.`; }
});
// A changed description makes the old checklist wrong: it is cleared, and Make checklist
// (or Start, which reads the description when there is no checklist) makes a new one.
$("fBrief").addEventListener("change", () => {
  if ($("fCriteria").value.trim()) {
    $("fCriteria").value = "";
    $("briefStatus").textContent = "Description changed - press Make checklist.";
  }
  saveFilters();
});

$("briefBtn").addEventListener("click", async () => {
  const brief = $("fBrief").value.trim();
  if (!brief) { $("briefStatus").textContent = "Describe the person first."; return; }
  $("briefBtn").disabled = true;
  $("briefStatus").textContent = "Reading your description...";
  try {
    const f = await chrome.runtime.sendMessage({ type: "SET_BRIEF", brief });
    if (!f) return;
    showFilters(f);
    $("briefStatus").textContent = f.briefError
      ? cap(`Could not make a checklist: ${f.briefError}`)
      : "Check the list and edit any line that is wrong.";
  } finally {
    $("briefBtn").disabled = false;
  }
});

chrome.runtime.sendMessage({ type: "GET_FILTERS" }).then((f) => { if (f) showFilters(f); })
  .catch(() => {});

// --- AI -----------------------------------------------------------------------------

// Until "Check keys" has loaded what the keys can call. Kept in step with ai.js.
const GEMINI_FALLBACK_MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-pro-latest"];
const ANTHROPIC_FALLBACK_MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];

function showAi(a) {
  const isAnthropic = a.provider === "anthropic";
  $("aiProvider").value = isAnthropic ? "anthropic" : "gemini";

  const keys = (isAnthropic ? a.anthropicKeys : a.keys) || [];
  const model = isAnthropic ? a.anthropicModel : a.model;
  const fallback = isAnthropic ? ANTHROPIC_FALLBACK_MODELS : GEMINI_FALLBACK_MODELS;
  const stored = (isAnthropic ? a.anthropicModels : a.models) || [];

  if (document.activeElement !== $("aiKeys")) $("aiKeys").value = keys.join("\n");
  $("aiKeys").placeholder = isAnthropic ? "sk-ant-..." : "AIza...";

  const models = [...new Set([...(stored.length ? stored : fallback), model].filter(Boolean))];
  $("aiModel").replaceChildren(...models.map((m) => new Option(m, m)));
  $("aiModel").value = model;

  $("aiStatus").textContent = a.summary || "";

  if (keys.length) badge("aiBadge", model, "on");
  else badge("aiBadge", "Add a key", "wait");
}

function readAi() {
  const isAnthropic = $("aiProvider").value === "anthropic";
  const base = {
    provider: $("aiProvider").value,
  };
  if (isAnthropic) {
    base.anthropicKeys = $("aiKeys").value.split(/\r?\n/);
    base.anthropicModel = $("aiModel").value;
  } else {
    base.keys = $("aiKeys").value.split(/\r?\n/);
    base.model = $("aiModel").value;
  }
  return base;
}

async function saveAi() {
  const a = await chrome.runtime.sendMessage({ type: "SET_AI", ai: readAi() });
  if (a) showAi(a);
}

for (const id of ["aiKeys", "aiModel"]) $(id).addEventListener("change", saveAi);

// The provider alone: the key box still shows the other provider's keys at this point,
// and saving it would file them under the new one.
$("aiProvider").addEventListener("change", async () => {
  const a = await chrome.runtime.sendMessage({ type: "SET_AI", ai: { provider: $("aiProvider").value } });
  if (a) showAi(a);
});

$("aiCheckBtn").addEventListener("click", async () => {
  $("aiCheckBtn").disabled = true;
  $("aiStatus").textContent = "Checking...";
  // Saved first: keys typed but not yet blurred have not fired "change".
  await saveAi();
  const r = await chrome.runtime.sendMessage({ type: "AI_CHECK" });
  $("aiCheckBtn").disabled = false;
  if (!r) return;
  if (r.ai) showAi(r.ai);
  $("aiStatus").textContent = r.results ? r.results.join(" · ") : cap(r.error || "Check failed");
});

chrome.runtime.sendMessage({ type: "GET_AI" }).then((a) => { if (a) showAi(a); })
  .catch(() => {});

// --- name and Telegram ------------------------------------------------------------

function showSettings(st) {
  // The default is the placeholder, so an empty box means "unnamed".
  $("nameIn").value = st.name === "LinkedIn Harvester" ? "" : st.name;
  $("tgToken").value = st.telegram.token;
  $("tgChat").value = st.telegram.chatId;
  $("tgEvents").checked = st.telegram.events !== false;
  $("tgCommands").checked = !!st.telegram.commands;
  $("tgBatch").value = st.telegram.batch;
  showTgStatus(st);
}

/**
 * The last send when it failed, whether commands are being read, and why the last
 * command was ignored: a missed message or a deaf bot is otherwise invisible.
 */
function showTgStatus(st) {
  // The poll may have updated the chat ID (a group that became a supergroup).
  if (document.activeElement !== $("tgChat")) $("tgChat").value = st.telegram.chatId;
  const ts = st.telegramStatus;
  const p = st.poll;
  const lines = [];
  if (ts && !ts.ok && ts.error) lines.push(`Last Telegram send failed: ${ts.error}`);
  if (st.telegram.commands) {
    lines.push(!p ? "Commands: not polled yet - reload the extension if this stays"
             : p.ok ? `Listening for commands as @${p.bot}`
             : `Commands not being read: ${p.error}`);
    if (st.pollNote) lines.push(st.pollNote.text);
  }
  $("tgStatus").textContent = lines.join(" · ");
  const t = st.telegram;
  if (!t.token || !t.chatId) badge("tgBadge", "Not set up");
  else if ((ts && !ts.ok && ts.error) || (t.commands && p && !p.ok)) badge("tgBadge", "Problem", "wait");
  else {
    const on = [t.events && "updates", t.batch && `links/${t.batch}`, t.commands && "commands"]
      .filter(Boolean);
    badge("tgBadge", on.length ? on.join(" · ") : "On", "on");
  }
}

// Kept current while the popup is open: a command sent from the phone shows its result
// here within a few seconds.
setInterval(() => {
  chrome.runtime.sendMessage({ type: "GET_SETTINGS" }).then((st) => { if (st) showTgStatus(st); })
    .catch(() => {});
}, 4000);

const readTelegram = () => ({
  token: $("tgToken").value, chatId: $("tgChat").value, events: $("tgEvents").checked,
  commands: $("tgCommands").checked,
  batch: Math.max(0, Math.min(200, Math.floor(Number($("tgBatch").value) || 0))),
});

async function saveTelegram() {
  const st = await chrome.runtime.sendMessage({ type: "SET_SETTINGS", telegram: readTelegram() });
  if (st) showSettings(st);
}

$("nameIn").addEventListener("change", () =>
  chrome.runtime.sendMessage({ type: "SET_SETTINGS", name: $("nameIn").value }));

for (const id of ["tgToken", "tgChat", "tgEvents", "tgCommands", "tgBatch"]) {
  $(id).addEventListener("change", saveTelegram);
}

$("tgTestBtn").addEventListener("click", async () => {
  $("err").textContent = "";
  $("tgTestBtn").disabled = true;
  // Saved first: a value typed but not yet blurred has not fired "change".
  await saveTelegram();
  const r = await chrome.runtime.sendMessage({ type: "TEST_TELEGRAM" });
  $("tgTestBtn").disabled = false;
  $("err").textContent = r && r.ok ? "Test message sent."
                                   : cap((r && r.error) || "Telegram test failed");
});

chrome.runtime.sendMessage({ type: "GET_SETTINGS" }).then((st) => { if (st) showSettings(st); })
  .catch(() => {});

// --- site access ------------------------------------------------------------------

const SITES = { origins: chrome.runtime.getManifest().host_permissions };

async function showAccess() {
  $("accessWarn").hidden = await chrome.permissions.contains(SITES);
}

// Called straight from the click: the browser only asks in response to a user action.
$("accessBtn").addEventListener("click", () => {
  chrome.permissions.request(SITES).then(showAccess)
    .catch((e) => { $("err").textContent = cap(String((e && e.message) || e)); });
});

showAccess();

// Two presses rather than a dialog: a popup cannot show window.confirm without closing
// itself. Nothing is kept between runs anyway, so what this loses is the current
// result set -- which is worth one confirmation if the file has not been taken yet.
let clearArmed = null;

$("clearBtn").addEventListener("click", async () => {
  if (!clearArmed) {
    clearArmed = setTimeout(() => {
      clearArmed = null;
      $("clearBtn").textContent = "Clear results";
      $("clearBtn").classList.remove("arm");
    }, 4000);
    $("clearBtn").textContent = qualified
      ? `Press again — ${qualified} qualified will be lost`
      : "Press again to clear";
    $("clearBtn").classList.add("arm");
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  $("clearBtn").textContent = "Clear results";
  $("clearBtn").classList.remove("arm");

  const r = await chrome.runtime.sendMessage({ type: "CLEAR" });
  $("err").textContent = r && r.ok ? "Cleared." : cap((r && r.error) || "Clear failed");
  refresh();
});

// The countdown ticks locally. Asking the worker every second to be told a number it
// already handed over would wake the service worker sixty times a minute for nothing.
setInterval(() => {
  if (last && last.running && !last.paused && last.nextAt) {
    $("session").textContent = statusLine(last);
  }
}, 500);

(async () => {
  refresh();
  // Two seconds while a run is on, because the phase and the current profile change
  // that often. Fifteen when idle: nothing moves, and there is no reason to keep
  // waking the service worker to be told so.
  let tick = null;
  const pace = () => {
    const want = running ? 2000 : 15000;   // paused counts as running: Resume should feel instant
    if (tick && tick.ms === want) return;
    if (tick) clearInterval(tick.id);
    tick = { ms: want, id: setInterval(() => { refresh().then(pace); }, want) };
  };
  pace();
})();
