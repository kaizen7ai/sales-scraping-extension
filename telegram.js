/**
 * Telegram: the user's own bot, told what the run is doing.
 *
 *   events   every run event -- start, stop and why, pause, sleep, wake, the AI check
 *            going down -- and the relay's notices, as they happen
 *   leads    every N newly qualified leads (N set in the popup), their URLs in one
 *            message; whatever is left over goes out when the run pauses or ends
 *   finish   one message when a run has gone through its whole search
 *   commands /status, /start, /stop, /pause, /resume, /limit sent to the bot, when
 *            switched on
 *
 * Commands are read by polling the bot (getUpdates), and Telegram hands each message to
 * one poller only. So each copy of the extension needs a bot of its own; several bots in
 * one group each answer a bare /status, and /stop@that_bot reaches only that one.
 *
 * The bot is entered in the popup and kept in storage.local: nothing ships with the
 * extension. The token is a credential -- anyone holding it can send as that bot -- so
 * it stays on this machine and goes only to api.telegram.org.
 *
 * A failed send is recorded for the popup, never turned into a run event: an event is
 * forwarded here, so a failure reported as one would only fail again.
 */

const KEY = "telegram";
const STATUS = "telegramStatus";     // { ok, error, at } of the last send
const OFFSET = "telegramOffset";     // the next update id to ask getUpdates for
const POLL = "telegramPoll";         // { ok, error, bot, at } of the last command poll
const POLL_WAIT_S = 20;              // getUpdates long poll, under MV3's ~30s idle limit
const STALE_S = 120;                 // a command older than this is not acted on
const LEADS = "telegramLeads";       // [{url, name}] qualified, not yet sent in a batch
const SENT = "telegramSent";         // how many leads have gone out since the last Start
const TIMEOUT_MS = 15000;
const GAP_MS = 1100;                 // Telegram allows about one message a second per chat
const MAX_TEXT = 3800;               // under Telegram's 4096-character limit
export const DEFAULT_BATCH = 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The bot as entered in the popup.
 *
 * {token, chatId, events, batch, commands}: `events` forwards run events and issues,
 * `batch` is how many new leads make one message (0 = no lead messages), `commands`
 * accepts commands from that chat. Commands start off: a bot shared by several copies
 * would hand each command to whichever copy asked first.
 */
export async function getTelegram() {
  const stored = await chrome.storage.local.get(KEY);
  const t = stored[KEY] || {};
  const batch = Number(t.batch);
  return {
    token: String(t.token || "").trim(),
    chatId: String(t.chatId || "").trim(),
    events: t.events !== false,
    batch: Number.isFinite(batch) && t.batch !== undefined && t.batch !== null && t.batch !== ""
      ? Math.max(0, Math.min(200, Math.floor(batch))) : DEFAULT_BATCH,
    commands: t.commands === true,
  };
}

/** Merged over what is stored, so saving the token does not reset the options. */
export async function setTelegram(patch) {
  const cur = await getTelegram();
  const next = { ...cur, ...patch };
  const t = { token: String(next.token || "").trim(), chatId: String(next.chatId || "").trim(),
              events: next.events !== false, batch: next.batch, commands: next.commands === true };
  // A new bot starts from its newest message, not from whatever the old one left.
  if (t.token !== cur.token) await chrome.storage.local.remove([OFFSET, POLL, NOTE]);
  await chrome.storage.local.set({ [KEY]: t });
  return getTelegram();
}

export async function telegramStatus() {
  const stored = await chrome.storage.local.get(STATUS);
  return stored[STATUS] || null;
}

const escape = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");

async function workerName() {
  // relay.js's setting, read directly: relay.js imports this file.
  const stored = await chrome.storage.local.get("workerName");
  return String(stored.workerName || "").trim() || "LinkedIn Harvester";
}

/**
 * Send a message: plain text, or Telegram's HTML subset with `parseMode` "HTML". Never
 * throws: a missed notification must not break a run. With no bot set up it sends
 * nothing and says so with `skipped`, which is not a failure.
 */
export async function notifyTelegram(text, parseMode = null, extra = {}) {
  const { token, chatId } = await getTelegram();
  if (!token || !chatId) return { ok: false, skipped: true, error: "no Telegram bot set up" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let r;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctl.signal,
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true,
                             ...(parseMode ? { parse_mode: parseMode } : {}), ...extra }),
    });
    const data = await res.json().catch(() => null);
    r = data && data.ok ? { ok: true }
      : { ok: false, error: (data && data.description) || `HTTP ${res.status}` };
  } catch (e) {
    r = { ok: false, error: e && e.name === "AbortError"
      ? `no answer from Telegram within ${TIMEOUT_MS / 1000}s`
      : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
  await chrome.storage.local.set({ [STATUS]: { ok: r.ok, error: r.error || null, at: Date.now() } });
  return r;
}

// --- the queue --------------------------------------------------------------------
//
// Everything below goes through one queue: messages leave in order, a second apart, and
// the stored lead list has one writer at a time.

let turn = Promise.resolve();
function inTurn(job) {
  const next = turn.then(job);
  turn = next.catch(() => {});
  return next;
}

const recent = new Map();             // message -> when it was last forwarded

/**
 * Forward a run event or issue, if the bot is set up and events are on. Not awaited by
 * callers that must not wait on Telegram.
 *
 * `dedupeMs` holds back the same text within that window: for issues that repeat on
 * every retry, such as the relay being unreachable.
 */
export function notifyEvent(message, { dedupeMs = 0 } = {}) {
  return inTurn(async () => {
    const t = await getTelegram();
    if (!t.token || !t.chatId || !t.events) return { ok: false, skipped: true };
    const text = String(message);
    const now = Date.now();
    if (dedupeMs && recent.get(text) > now - dedupeMs) return { ok: false, skipped: true };
    recent.set(text, now);
    if (recent.size > 200) recent.delete(recent.keys().next().value);
    const r = await notifyTelegram(`<b>${escape(await workerName())}</b>\n${escape(text)}`, "HTML");
    await sleep(GAP_MS);
    return r;
  });
}

/** The lead messages: a heading, then one URL per line, split to fit Telegram's limit. */
export function leadMessages(name, leads, heading) {
  const lines = leads.map((l, i) => `${i + 1}. ${escape(l.url)}`);
  const head = `<b>${escape(name)}</b>\n${escape(heading)}`;
  const out = [];
  let cur = head;
  for (const line of lines) {
    if (cur.length + line.length + 1 > MAX_TEXT) { out.push(cur); cur = `${head} (continued)`; }
    cur += "\n" + line;
  }
  out.push(cur);
  return out;
}

async function sendLeads(list, heading) {
  const name = await workerName();
  for (const text of leadMessages(name, list, heading)) {
    const r = await notifyTelegram(text, "HTML");
    await sleep(GAP_MS);
    if (!r.ok) return r;
  }
  return { ok: true };
}

async function storedLeads() {
  const stored = await chrome.storage.local.get(LEADS);
  return stored[LEADS] || [];
}

export async function leadsSent() {
  const stored = await chrome.storage.local.get(SENT);
  return stored[SENT] || 0;
}

const addSent = async (n) => chrome.storage.local.set({ [SENT]: (await leadsSent()) + n });

/** Back to 0, once anything being sent has gone. Returns the leads still waiting. */
export function resetLeadsSent() {
  return inTurn(async () => {
    await chrome.storage.local.set({ [SENT]: 0 });
    return (await storedLeads()).length;
  });
}

/**
 * Add a newly qualified lead to the next lead message, and send it once there are
 * `batch` of them. A failed send keeps them all for the next try.
 */
export function queueLead({ url, name }) {
  return inTurn(async () => {
    const t = await getTelegram();
    if (!t.token || !t.chatId || !t.batch) return { ok: false, skipped: true };
    const list = await storedLeads();
    if (!list.some((l) => l.url === url)) list.push({ url, name: name || null });
    await chrome.storage.local.set({ [LEADS]: list });
    if (list.length < t.batch) return { ok: true, queued: list.length };
    const sent = list.slice(0, t.batch);
    const r = await sendLeads(sent, `${sent.length} new leads:`);
    if (r.ok) {
      const gone = new Set(sent.map((l) => l.url));
      await chrome.storage.local.set({ [LEADS]: (await storedLeads()).filter((l) => !gone.has(l.url)) });
      await addSent(sent.length);
    }
    return r;
  });
}

/** When a run pauses or ends: send whatever is waiting, fewer than a full batch or not. */
export function flushLeadBatch(why = "run ended") {
  return inTurn(async () => {
    const t = await getTelegram();
    const list = await storedLeads();
    if (!t.token || !t.chatId || !t.batch || !list.length) return { ok: false, skipped: true };
    const r = await sendLeads(list, `${list.length} new lead(s), ${why}:`);
    if (r.ok) {
      await chrome.storage.local.set({ [LEADS]: [] });
      await addSent(list.length);
    }
    return r;
  });
}

// --- commands -----------------------------------------------------------------------
//
// The bot is asked for new messages with a held-open getUpdates, again and again while
// commands are on; the alarm in background.js restarts the loop if the worker was
// killed. Only messages from the configured chat are read, only recent ones are acted
// on, and a command addressed to another bot (/stop@other_bot) is left to that bot.

export { escape as escapeHtml };

export async function pollStatus() {
  const stored = await chrome.storage.local.get(POLL);
  return stored[POLL] || null;
}

const savePoll = (p) => chrome.storage.local.set({ [POLL]: { ...p, at: Date.now() } });

// Why the last command was not acted on, or a change made on Telegram's word. Kept apart
// from POLL, which every successful poll overwrites.
const NOTE = "telegramPollNote";
const saveNote = (text) => chrome.storage.local.set({ [NOTE]: { text, at: Date.now() } });

export async function pollNote() {
  const stored = await chrome.storage.local.get(NOTE);
  const n = stored[NOTE];
  return n && Date.now() - n.at < 60 * 60 * 1000 ? n : null;   // an hour old is history
}

async function api(token, method, params, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params), signal: ctl.signal,
    });
    const data = await res.json().catch(() => null);
    return data && data.ok ? { ok: true, result: data.result }
      : { ok: false, status: res.status, error: (data && data.description) || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, error: e && e.name === "AbortError"
      ? "no answer from Telegram" : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** "/stop@my_bot now" is { cmd: "stop", bot: "my_bot", arg: "now" }; not a command, null. */
export function parseCommand(text) {
  const m = /^\/([a-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(String(text || "").trim());
  return m ? { cmd: m[1].toLowerCase(), bot: m[2] || null, arg: (m[3] || "").trim() } : null;
}

let polling = false;
let me = { token: null, username: null };

/**
 * Read and answer commands until they are switched off or Telegram refuses. One loop at
 * a time. `handle(cmd, arg, {addressed})` returns the HTML reply, or null for none.
 */
export async function pollCommands(handle) {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      const t = await getTelegram();
      if (!t.token || !t.chatId || !t.commands) return;
      if (me.token !== t.token) {
        const r = await api(t.token, "getMe", {}, TIMEOUT_MS);
        if (!r.ok) { await savePoll({ ok: false, error: `the bot token was refused: ${r.error}` }); return; }
        me = { token: t.token, username: r.result.username };
      }
      const offset = (await chrome.storage.local.get(OFFSET))[OFFSET];
      if (offset === undefined) {
        // First poll for this bot: what was sent before commands were on is not acted on.
        const r = await api(t.token, "getUpdates", { offset: -1, timeout: 0 }, TIMEOUT_MS);
        if (!r.ok) { await savePoll({ ok: false, bot: me.username, error: r.error }); return; }
        const last = r.result[r.result.length - 1];
        await chrome.storage.local.set({ [OFFSET]: last ? last.update_id + 1 : 0 });
        continue;
      }
      const r = await api(t.token, "getUpdates",
        { offset, timeout: POLL_WAIT_S, allowed_updates: ["message"] }, (POLL_WAIT_S + 5) * 1000);
      if (!r.ok) {
        await savePoll({ ok: false, bot: me.username, error: r.status === 409
          ? `${r.error} - something else reads this bot's messages; give each copy its own bot`
          : r.error });
        return;                                   // the alarm tries again shortly
      }
      await savePoll({ ok: true, error: null, bot: me.username });
      for (const u of r.result) {
        await chrome.storage.local.set({ [OFFSET]: u.update_id + 1 });
        const msg = u.message;
        if (!msg) continue;
        const from = String(msg.chat && msg.chat.id);
        // A group turned into a supergroup (changing its settings or admins can do it)
        // gets a new id. Telegram says so from the old one; follow it there.
        if (msg.migrate_to_chat_id && from === t.chatId) {
          const to = String(msg.migrate_to_chat_id);
          await setTelegram({ chatId: to });
          t.chatId = to;
          await saveNote(`The group became a supergroup, so its chat ID changed: now ${to}. ` +
                         "Updated here - enter it in the other copies too.");
          continue;
        }
        const c = parseCommand(msg.text);
        if (!c) continue;
        // Ignored commands say why: silence is indistinguishable from a broken bot.
        if (from !== t.chatId) {
          await saveNote(`A command came from chat ${from}, but this copy listens to chat ` +
                         `${t.chatId}. If that is your group, enter ${from} as the chat ID.`);
          continue;
        }
        const age = msg.date ? Math.round(Date.now() / 1000 - msg.date) : 0;
        if (age > STALE_S) {
          await saveNote(`Ignored /${c.cmd}: it was sent ${age}s ago, over the ${STALE_S}s limit. ` +
                         "If you sent it just now, this PC's clock is wrong.");
          continue;
        }
        if (c.bot && c.bot.toLowerCase() !== String(me.username).toLowerCase()) continue;
        let reply;
        try { reply = await handle(c.cmd, c.arg, { addressed: !!c.bot }); }
        catch (e) { reply = `That failed: ${escape((e && e.message) || e)}`; }
        if (reply) {
          await inTurn(async () => {
            await notifyTelegram(`<b>${escape(await workerName())}</b>\n${reply}`, "HTML",
              { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } });
            await sleep(GAP_MS);
          });
        }
      }
    }
  } finally {
    polling = false;
  }
}

/**
 * A grid drawn with box characters. Telegram has no table markup, but it shows a <pre>
 * block in a monospaced font, where these line up into a real table. Numbers are
 * right-aligned, each column as wide as its widest cell.
 */
export function boxTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map((r) => String(r[i]).length)));
  const rule = (l, m, r) => l + widths.map((w) => "─".repeat(w + 2)).join(m) + r;
  const line = (cells, align) => "│" + cells.map((c, i) => {
    const t = String(c);
    return " " + (align === "right" ? t.padStart(widths[i]) : t.padEnd(widths[i])) + " ";
  }).join("│") + "│";
  return [rule("┌", "┬", "┐"), line(headers), rule("├", "┼", "┤"),
          ...rows.map((r) => line(r, "right")), rule("└", "┴", "┘")].join("\n");
}

/**
 * The end-of-pool report, as HTML for Telegram: the greeting, the numbers as a table,
 * and the question.
 *
 * Profiles: captured from the search; Enriched: lead pages read in full; Leads: the
 * ones that qualified; Sent: how many of those the server has.
 */
export function finishedMessage({ captured, enriched, leads, sent }) {
  const table = boxTable(["Profiles", "Enriched", "Leads", "Sent"],
                         [[captured, enriched, leads, sent]]);
  // Only digits and box characters go inside the <pre>: nothing there needs escaping.
  return "Sir, I've finished going through the current pool. Here's the result:\n\n" +
         `<pre>${table}</pre>\n\n` +
         "Shall I move on to a new pool?";
}
