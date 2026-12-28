/**
 * The lead limit: how many new leads this copy finds before the run pauses.
 *
 * It has three states, and "not set" is deliberately different from "no limit": with no
 * limit set a run will not start or resume, so every block of reading is chosen. Reaching
 * the limit clears it, and the next block needs a new one.
 *
 *   null   not set -- Start and Resume are refused
 *   0      no limit -- stays until changed
 *   n      pause after n new leads, counted from the start of this block
 *
 * Kept in storage.local, like the other settings: each copy has its own, and the counts
 * outlive a restarted worker. Written only by the run loop and by Start.
 */

const LIMIT = "leadLimit";
const COUNTS = "leadCounts";          // { found, block }: since the last Start, this block

export const NEED_LIMIT = "set a limit first (0 = no limit)";

/** A whole number, null for an empty box, undefined for anything else. */
export function parseLimit(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  return /^\d+$/.test(text) ? Number(text) : undefined;
}

export async function getLimit() {
  const stored = await chrome.storage.local.get(LIMIT);
  return stored[LIMIT] ?? null;
}

export async function setLimit(limit) {
  if (limit === null) await chrome.storage.local.remove(LIMIT);
  else await chrome.storage.local.set({ [LIMIT]: limit });
}

async function counts() {
  const stored = await chrome.storage.local.get(COUNTS);
  return { found: 0, block: 0, ...(stored[COUNTS] || {}) };
}

/** A new lead. Returns the limit it reached, which is now cleared, or 0. */
export async function countLead() {
  const c = await counts();
  const limit = await getLimit();
  c.found += 1;
  if (limit > 0) c.block += 1;              // leads found with no limit are not a block
  const reached = limit > 0 && c.block >= limit;
  if (reached) c.block = 0;
  await chrome.storage.local.set({ [COUNTS]: c });
  if (reached) await setLimit(null);
  return reached ? limit : 0;
}

/** `waiting` leads held over from before still count as found and not sent. */
export async function resetCounts(waiting) {
  await chrome.storage.local.set({ [COUNTS]: { found: waiting, block: 0 } });
}

/** The popup's and /status's numbers. `left` is a count, or what to say instead of one. */
export async function leadProgress(sent) {
  const [c, limit] = await Promise.all([counts(), getLimit()]);
  return {
    sent,
    notSent: Math.max(0, c.found - sent),
    limit,
    block: c.block,
    left: limit === null ? "Set limit" : limit === 0 ? "No limit" : Math.max(0, limit - c.block),
  };
}
