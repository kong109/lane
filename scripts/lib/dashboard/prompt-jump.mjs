import { labelOf } from "./actions-lifecycle.mjs";
import { scrollRexPane, showRexPane } from "./actions-rex.mjs";
import { tmuxCall, tmuxTarget } from "./data-tmux.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("./actions-lifecycle.mjs").Row} Row
 * @typedef {import("./prompt-history.mjs").PromptEntry} PromptEntry
 * @typedef {import("./prompt-history.mjs").PromptHistory} PromptHistory
 * @typedef {{ preview: string, entries: PromptEntry[] }} PromptHistory
 * @typedef {(context: Context, row: Row) => Promise<string>} CapturePromptPane
 */

/** Non-blank rows that must still sit above a prompt to know it again after it has moved. */
const CONTEXT_ROWS = 8;

/** @param {string} text */
const plainRows = (text) => text.split("\n").map((line) => line.replace(/\u001b\[[0-9;:]*m/g, "").trimEnd());

/** @param {string} text */
const squash = (text) => text.replace(/\s+/g, "");

/** @param {string} label */
const agentGone = (label) => new Error(`The agent in '${label}' is gone; refresh and try again`);

/** @param {string} label */
const promptGone = (label) =>
  new Error(`That prompt is no longer in the scrollback of '${label}'. Press Enter to preview it here.`);

/**
 * Where row `at` of an earlier capture is in a later one, or `null` when that
 * is not certain. Scrollback gains rows at its end and loses them at its start,
 * so a row is known by the rows above it, which also tells repeats of the same
 * prompt apart.
 *
 * @param {string[]} before
 * @param {number} at
 * @param {string[]} now
 * @returns {number | null}
 */
function findRow(before, at, now) {
  let best = null;
  let bestScore = -1;
  let tied = false;
  for (let row = 0; row < now.length; row++) {
    if (now[row] !== before[at]) continue;
    let same = 0;
    let solid = 0;
    while (same < Math.min(row, at) && now[row - same - 1] === before[at - same - 1]) {
      same++;
      if (now[row - same] !== "") solid++;
    }
    const unmoved = row === at && same === at;
    if (!unmoved && solid < CONTEXT_ROWS) continue;
    // In order: still in place, then matching all the way to the first row, then the longest match.
    const score = unmoved ? Infinity : same === row ? now.length + same : same;
    if (score > bestScore) {
      best = row;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/**
 * Whether the row `entry.line` names shows the start of the prompt.
 *
 * @param {string[]} rows
 * @param {PromptEntry} entry
 */
function showsPrompt(rows, entry) {
  if (entry.line === null) return false;
  const start = squash(entry.text.split("\n")[0]).slice(0, 8);
  return squash(`${rows[entry.line] ?? ""}${rows[entry.line + 1] ?? ""}`).includes(start);
}

/**
 * The row of `printed` where row `at` of `joined` starts. `joined` has the rows
 * a long line wraps across as one, and copy mode counts them apart, so both are
 * walked up from their ends.
 *
 * @param {string[]} joined
 * @param {string[]} printed
 * @param {number} at
 * @returns {number | null}
 */
function wrappedStart(joined, printed, at) {
  const lines = joined.map(squash);
  const rows = printed.map(squash);
  while (lines.at(-1) === "") lines.pop();
  while (rows.at(-1) === "") rows.pop();
  let row = rows.length;
  for (let line = lines.length - 1; line >= at; line--) {
    if (row === 0) return null;
    let text = rows[--row];
    while (text !== lines[line] && row > 0 && lines[line].endsWith(text)) text = rows[--row] + text;
    if (text !== lines[line]) return null;
  }
  return row;
}

/**
 * Put a tmux pane in copy mode with the prompt at its top. Only copy mode
 * commands (`send-keys -X`) are used, which tmux refuses outside a mode, so
 * nothing can reach the agent.
 *
 * @param {Context} context
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {(now: string[]) => number} find the prompt's row, or a throw
 * @param {string} label
 */
async function scrollTmux(context, driver, session, find, label) {
  const target = tmuxTarget(session);
  if (!target) throw agentGone(label);
  const call = tmuxCall(context);
  const pane = target.paneId;

  await driver.focus(session);
  const state = await call(["display-message", "-p", "-t", pane, "#{pid}-#{start_time} #{pane_in_mode}"]);
  const [epoch, inMode] = state.trim().split(" ");
  if (epoch !== target.epoch) throw agentGone(label);
  // A copy mode left open still shows the output as it was when it began.
  if (inMode === "1") await call(["send-keys", "-X", "-t", pane, "cancel"]);

  // One command list, so no output lands between the two captures.
  const split = `lane-split-${process.pid}-${Date.now()}`;
  const printed = await call([
    "capture-pane", "-p", "-J", "-t", pane, "-S", "-", ";",
    "display-message", "-p", "-t", pane, `${split} #{history_size}`, ";",
    "capture-pane", "-p", "-t", pane, "-S", "-",
  ]);
  const [joined, history, wrapped] = printed.split(new RegExp(`^${split} (\\d+)\\n`, "m"));
  if (wrapped === undefined) throw new Error("tmux capture-pane returned unreadable output");

  const lines = plainRows(joined);
  const top = wrappedStart(lines, wrapped.split("\n"), find(lines));
  if (top === null) throw promptGone(label);
  if (top >= Number(history)) return;

  await call(["copy-mode", "-t", pane]);
  await call(["send-keys", "-X", "-t", pane, "history-top"]);
  if (top > 0) await call(["send-keys", "-X", "-t", pane, "-N", String(top), "scroll-down"]);
}

/**
 * Show the agent's pane with the chosen prompt at its top. Nothing is typed
 * into the pane, and nothing moves unless the prompt is still there.
 *
 * @param {Context} context
 * @param {Row} row
 * @param {PromptHistory} history the scrollback the prompt was picked from
 * @param {PromptEntry} entry
 * @param {{ capturePromptPane?: CapturePromptPane }} [deps]
 * @returns {Promise<void>}
 */
export async function jumpToPrompt(context, row, history, entry, deps = {}) {
  const line = entry.line;
  if (line === null) throw new Error("This prompt has no pane location.");
  const label = labelOf(row);
  const session = typeof row.session === "string" ? row.session : "";
  const mux = row.mux ?? row.lane?.mux;
  const driver = session && mux ? await context.driverFor(/** @type {any} */ (mux)) : null;
  if (!driver) throw new Error(`No agent is running in '${label}'`);
  if (driver.id !== "rex" && driver.id !== "tmux") {
    throw new Error(`Jumping to a prompt works in Rex and tmux, not ${driver.id}. Press Enter to preview it here.`);
  }
  if (!(await driver.alive(session))) throw agentGone(label);

  const capture = deps.capturePromptPane ?? (await import("./prompt-history.mjs")).capturePromptPane;
  const before = plainRows(history.preview);
  /** @param {string[]} now */
  const find = (now) => {
    // The history reader may have expanded a collapsed paste that the pane never printed in full.
    const selected = history.entries.includes(entry) || showsPrompt(before, entry);
    const at = selected ? findRow(before, line, now) : null;
    if (at === null) throw promptGone(label);
    return at;
  };
  const current = async () => {
    const rows = plainRows(await capture(context, row));
    return { rows, at: find(rows) };
  };
  await current();

  if (driver.id === "tmux") return scrollTmux(context, driver, session, find, label);

  const shown = await showRexPane(context, driver, session);
  if (!shown) throw new Error(`Jumped to '${label}', but could not scroll it: no Rex.app answered.`);
  // Showing a pane can resize it, and the agent may have printed more.
  const { rows, at } = await current();
  await scrollRexPane(context, shown, rows.length - at);
}
