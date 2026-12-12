import { branchList } from "../git.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../dashboard-table.mjs").DashboardRow & {
 *   id: string,
 *   mainPath?: string,
 *   lane: import("../types.mjs").Lane | null,
 *   mux: string | null,
 *   session: string | null,
 *   cwd: string | null,
 *   title: string,
 *   current: boolean,
 *   base: string | null,
 *   git: { added: number, deleted: number, branchAdded: number, branchDeleted: number, gone: boolean } | null,
 *   pr: { number: number, title: string, url: string, state: "OPEN" | "CLOSED" | "MERGED" } | null,
 * }} Row
 * @typedef {{ type: "key", key: string }
 *   | { type: "paste", text: string }
 *   | { type: "mouse", x: number, y: number, button: "left" | "right" | "up" | "down" }
 *   | { type: "item", index: number }} DialogEvent
 * @typedef {object} Services
 * @property {Context} context
 * @property {string} [mux]
 * @property {() => Array<{ key: string, label: string }>} commands
 * @property {(action: string, row: Row, options?: object) => Promise<string | void>} act
 * @property {(text: string) => void} progress
 * @typedef {{ type: string, key?: string }} Effect
 */

/**
 * What the renderer draws. Every other field belongs to the dialog's kind.
 * @typedef {{ kind: string, title: string, lines: string[], items: string[], index: number, query?: string, footer: string } & Record<string, any>} Dialog
 */

/**
 * How one dialog kind behaves. `open` returns the dialog, or null when there is nothing to show.
 * `view` rebuilds the strings the renderer reads. `on` handles one key or paste.
 * `click` is the key that a click on an item stands for; kinds without it ignore the mouse.
 * @typedef {object} Kind
 * @property {(state: any, services: Services) => Dialog | null | Promise<Dialog | null>} open
 * @property {(dialog: Dialog) => void} view
 * @property {(state: any, dialog: Dialog, event: DialogEvent, services: Services) => Effect | null | Promise<Effect | null>} on
 * @property {string} [click]
 */

const GIT_TIMEOUT_MS = 10_000;

const UNSAFE = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩﻿]/g;

/**
 * Drop terminal controls and direction overrides.
 * @param {unknown} value
 */
export function strip(value) {
  return String(value ?? "").replace(UNSAFE, "");
}

/**
 * One line of text from git, gh or an error, safe to draw.
 * @param {unknown} value
 */
export function plain(value) {
  return String(value ?? "").replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
}

/**
 * @param {number} index
 * @param {number} count
 */
export function clamp(index, count) {
  return Math.max(0, Math.min(Number.isInteger(index) ? index : 0, count - 1));
}

const ARROWS = new Map([["Down", 1], ["Ctrl+n", 1], ["Up", -1], ["Ctrl+p", -1]]);
export const VIM = new Map([["j", 1], ["k", -1]]);

/**
 * Move the cursor for a cursor key. Returns false for any other event.
 * @param {Dialog} dialog
 * @param {DialogEvent} event
 * @param {Map<string, number>} [extra]
 */
export function step(dialog, event, extra) {
  const delta = ARROWS.get(event.key) ?? extra?.get(event.key);
  if (!delta) return false;
  dialog.index = clamp(dialog.index + delta, dialog.items.length);
  return true;
}

/** @param {DialogEvent} event */
function typed(event) {
  if (event.type === "paste") {
    return strip(event.text.split(/[\r\n]+/).find((line) => line.trim()) ?? "").trim();
  }
  return [...event.key].length === 1 ? strip(event.key) : "";
}

/**
 * Apply a typing, pasting or deleting event to a query.
 * @param {string} query
 * @param {DialogEvent} event
 * @returns {string | null} the new query, or null when the event does not edit text
 */
export function editQuery(query, event) {
  const text = typed(event);
  if (text) return query + text;
  switch (event.key) {
    case "Backspace":
      return [...query].slice(0, -1).join("");
    case "Ctrl+w":
      return query.trimEnd().replace(/[^\s/-]*$/, "").replace(/[\s/-]$/, "");
    case "Ctrl+u":
      return "";
    default:
      return null;
  }
}

/**
 * Whether every character of `query` appears in `target` in order, ignoring case.
 * @param {string} query
 * @param {string} target
 */
export function fuzzyMatch(query, target) {
  const text = target.toLowerCase();
  let from = 0;
  for (const char of query.toLowerCase()) {
    const at = text.indexOf(char, from);
    if (at === -1) return false;
    from = at + char.length;
  }
  return true;
}

/**
 * Rank a lowercase `query` against a lowercase `target`: prefix, then word start, then
 * substring, then scattered characters. Null means no match.
 * @param {string} query
 * @param {string} target
 * @returns {number | null}
 */
export function fuzzyScore(query, target) {
  if (target.startsWith(query)) return 1000 + query.length;
  if (target.split(/\s+/).some((word) => word.startsWith(query))) return 800 + query.length;
  if (target.includes(query)) return 500 + query.length;
  let score = 0;
  let from = 0;
  for (const char of query) {
    const at = target.indexOf(char, from);
    if (at === -1) return null;
    if (from > 0 && at === from) score += 5;
    from = at + char.length;
  }
  return score + [...query].length;
}

/**
 * The row under the cursor.
 * @param {any} state
 * @returns {Row | null}
 */
export function selected(state) {
  return state.rows?.[state.index] ?? null;
}

/**
 * Refuse to open a dialog and say why in the status line.
 * @param {any} state
 * @param {string} message
 * @returns {null}
 */
export function deny(state, message) {
  state.message = message;
  return null;
}

/** @param {Row} row */
export function nameOf(row) {
  return plain(row.handle ?? row.branch ?? row.path.split(/[\\/]/).filter(Boolean).pop()) || plain(row.path);
}

/**
 * @template T
 * @param {Promise<T>} task
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
export async function bounded(task, ms, what) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {Services} services
 * @param {Row} row
 * @returns {Promise<Io>}
 */
export async function ioFor(services, row) {
  if (row.host === "local") return services.context.local;
  return services.context.ioFor(row.host, row.mux ?? row.lane?.mux ?? services.mux);
}

/**
 * Run a git query in the row's worktree, on the row's host.
 * @template T
 * @param {Services} services
 * @param {Row} row
 * @param {(io: Io, dir: string) => Promise<T>} query
 * @returns {Promise<T>}
 */
export async function gitIn(services, row, query) {
  const run = async () => query(await ioFor(services, row), row.path);
  return bounded(run(), GIT_TIMEOUT_MS, "git");
}

/**
 * Local branches of the row's repository, or null when git cannot list them.
 * @param {Services} services
 * @param {Row} row
 * @returns {Promise<string[] | null>}
 */
export async function listBranches(services, row) {
  try {
    const names = await gitIn(services, row, branchList);
    return names.filter((name) => strip(name) === name);
  } catch {
    return null;
  }
}

/**
 * Run a confirmed action on its retained target and report the outcome in the status line.
 * @param {any} state
 * @param {Services} services
 * @param {string} action
 * @param {Row} row
 * @param {object} options
 * @param {{ doing: string, done: string, failed: string }} words
 * @returns {Promise<boolean>} whether the action succeeded
 */
export async function perform(state, services, action, row, options, words) {
  services.progress(words.doing);
  try {
    const status = await services.act(action, row, options);
    state.message = (typeof status === "string" && plain(status)) || words.done;
    return true;
  } catch (err) {
    state.message = `${words.failed}: ${plain(err?.message ?? err)}`;
    return false;
  }
}
