import { assertSendable } from "../commands/send.mjs";
import {
  addRow,
  closeRow,
  exactName,
  labelOf,
  openRow,
  plain,
  recheck,
  removeRow,
  runService,
} from "./actions-lifecycle.mjs";
import { paneOnlyRef, sameAgent } from "./data-tmux.mjs";
import { blockOnlyRef, isRexRef, showRexPane } from "./actions-rex.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("./actions-lifecycle.mjs").Row} Row
 * @typedef {{ type: "key", key: string, raw?: string }
 *   | { type: "paste", text: string }
 *   | { type: "mouse" }} InputEvent
 * @typedef {{
 *   event?: InputEvent,
 *   text?: string,
 *   keepBranch?: boolean,
 *   force?: boolean,
 *   branch?: string,
 *   pr?: number | string,
 *   base?: string | null,
 * }} ActOptions
 */

/** Lines of terminal output a preview holds. */
export const CAPTURE_LINES = 200;

/** Where the guide to hosts and multiplexers lives. */
export const GUIDE_URL = "https://github.com/kong109/lane#multiplexers-and-hosts";

const OPEN_TIMEOUT_MS = 10000;

const KEY_NAMES = Object.freeze({
  Enter: "Enter",
  Return: "Enter",
  Esc: "Escape",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "BSpace",
  Delete: "DC",
  Insert: "IC",
  Space: "Space",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PPage",
  PageDown: "NPage",
});

const MODIFIERS = Object.freeze({ Ctrl: "C-", Control: "C-", Alt: "M-", Meta: "M-", Shift: "S-" });

/**
 * Turn one dashboard event into what a driver sends: literal text, a paste,
 * or a named key. Returns `null` for events that carry no input.
 *
 * @param {InputEvent | null | undefined} event
 * @returns {{ text: string, paste: boolean } | { keys: string[] } | null}
 */
export function inputFor(event) {
  if (!event || typeof event !== "object") return null;
  if (event.type === "paste") {
    return typeof event.text === "string" && event.text.length > 0 ? { text: event.text, paste: true } : null;
  }
  if (event.type !== "key" || typeof event.key !== "string" || event.key.length === 0) return null;

  const key = event.key;
  if ([...key].length === 1) {
    return key === " " ? { keys: ["Space"] } : { text: key, paste: false };
  }
  if (Object.hasOwn(KEY_NAMES, key)) {
    return { keys: [KEY_NAMES[/** @type {keyof typeof KEY_NAMES} */ (key)]] };
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return { keys: [key] };

  const plusBase = key.length > 2 && key.endsWith("++");
  const cut = plusBase ? key.length - 2 : key.lastIndexOf("+");
  if (cut <= 0) return null;
  const base = plusBase ? "+" : key.slice(cut + 1);
  let prefix = "";
  for (const part of key.slice(0, cut).split("+")) {
    if (!Object.hasOwn(MODIFIERS, part)) return null;
    prefix += MODIFIERS[/** @type {keyof typeof MODIFIERS} */ (part)];
  }
  if (prefix.length === 0) return null;
  if (prefix === "S-" && base === "Tab") return { keys: ["BTab"] };

  /** @type {string | null} */
  let name = null;
  if (Object.hasOwn(KEY_NAMES, base)) {
    name = KEY_NAMES[/** @type {keyof typeof KEY_NAMES} */ (base)];
  } else if (/^F([1-9]|1[0-2])$/.test(base)) {
    name = base;
  } else if ([...base].length === 1) {
    name = base === " " ? "Space" : /^[A-Za-z]$/.test(base) ? base.toLowerCase() : base;
  }
  return name === null ? null : { keys: [`${prefix}${name}`] };
}

/**
 * Remove everything from captured terminal output that could act on the
 * dashboard's terminal. Colour and text style sequences stay. Other escape
 * sequences and control characters go.
 *
 * @param {string} raw
 * @returns {string}
 */
export function cleanCapture(raw) {
  // Rex VT represents blank cells with cursor-forward. Bound the total expansion.
  let remainingSpaces = CAPTURE_LINES * 4096;
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    // OSC, DCS, APC, PM and SOS strings, up to their terminator.
    .replace(/\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, "")
    .replace(/\u001b\[([0-?]*)([ -/]*)([@-~])/g, (seq, params, mid, final) => {
      if (mid !== "") return "";
      if (final === "m" && /^[0-9;:]*$/.test(params)) return seq;
      if (final !== "C" || !/^\d*$/.test(params)) return "";
      const count = Number(params) || 1;
      if (count > remainingSpaces) return "";
      remainingSpaces -= count;
      return " ".repeat(count);
    })
    .replace(/\u001b(?!\[[0-9;:]*m)[ -/]*[0-~]?/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/g, "");
}

/**
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row | null | undefined} row
 * @returns {Promise<LaneDriver | null>}
 */
async function driverOf(context, mux, row) {
  const id = row?.mux ?? row?.lane?.mux ?? mux ?? null;
  if (!id) return null;
  return context.driverFor(/** @type {any} */ (id));
}

/**
 * @param {Row | null | undefined} row
 * @returns {Row}
 */
function need(row) {
  if (!row || typeof row !== "object") throw new Error("Nothing is selected");
  return row;
}

/**
 * The row's pane, which must still be running.
 *
 * @param {LaneDriver | null} driver
 * @param {Row} row
 * @returns {Promise<{ driver: LaneDriver, session: string }>}
 */
async function livePane(driver, row) {
  const session = typeof row.session === "string" ? row.session : "";
  if (!driver || session.length === 0) throw new Error(`No agent is running in '${labelOf(row)}'`);
  if (!(await driver.alive(session))) {
    throw new Error(`The agent in '${labelOf(row)}' is gone; refresh and try again`);
  }
  return { driver, session };
}

/**
 * Show a pane and hand it the keyboard, in the way its multiplexer needs.
 *
 * @param {Context} context
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {boolean} peek
 * @returns {Promise<void>}
 */
async function show(context, driver, session, peek) {
  if (driver.id === "rex" && isRexRef(session)) {
    await showRexPane(context, driver, session, { peek });
    return;
  }
  await driver.focus(session);
}

/**
 * Jump to a row: to its running pane, or else to its worktree's window,
 * which `lane open` shows or starts.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @param {boolean} peek
 * @returns {Promise<string | undefined>}
 */
async function jump(context, mux, row, peek) {
  const driver = await driverOf(context, mux, row);
  const session = typeof row.session === "string" ? row.session : "";
  if (driver && session.length > 0 && (await driver.alive(session))) {
    await show(context, driver, session, peek);
    return undefined;
  }
  const reopen = session.length === 0 || Boolean(row.lane);
  if (!reopen || typeof row.path !== "string" || row.path.length === 0) {
    throw new Error(`The agent in '${labelOf(row)}' is gone; refresh and try again`);
  }

  const opened = await openRow(context, mux, row, { background: true });
  if (!opened.session) return `Opened '${labelOf(row)}'`;
  const openedDriver = opened.mux ? await context.driverFor(/** @type {any} */ (opened.mux)) : driver;
  if (!openedDriver) return `Opened '${labelOf(row)}'`;
  await show(context, openedDriver, opened.session, peek);
  return `Opened '${labelOf(row)}'`;
}

/**
 * @param {Context} context
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {Row} row
 */
async function currentAgent(context, driver, session, row) {
  const seen = await driver.status(session);
  if (seen && driver.id === "tmux" && !(await sameAgent(context, session, row.kind, seen))) return null;
  return seen;
}

/**
 * Forward one key or paste to the row's pane as the user typed it.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @param {InputEvent | undefined} event
 * @returns {Promise<undefined>}
 */
async function forward(context, mux, row, event) {
  const input = inputFor(event);
  if (!input) return undefined;
  const driver = await driverOf(context, mux, row);
  const session = typeof row.session === "string" ? row.session : "";
  if (!driver || !session || !(await currentAgent(context, driver, session, row))) {
    throw new Error(`No agent is running in '${labelOf(row)}'`);
  }
  if ("keys" in input) {
    await driver.keys(session, input.keys);
  } else {
    await driver.send(session, input.text, { submit: false, paste: input.paste });
  }
  return undefined;
}

/**
 * Send a prompt and submit it. A lane's own agent goes through `lane send`,
 * which keeps Lane's delivery rules. Any other pane gets the text directly.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @param {unknown} text
 * @returns {Promise<string>}
 */
async function sendPrompt(context, mux, row, text) {
  if (typeof text !== "string" || text.trim().length === 0) throw new Error("Nothing to send");
  const { driver, session } = await livePane(await driverOf(context, mux, row), row);
  const label = labelOf(row);

  if (row.lane && typeof row.path === "string" && row.path.length > 0) {
    const checked = await recheck(context, mux, row);
    if (checked.lane?.session === session) {
      const name = await exactName(context, row, checked);
      if (driver.id === "tmux") assertSendable(await currentAgent(context, driver, session, row), label, false, new Date());
      await runService(context, checked.cwd, ["send", "--", name, text], "");
      return `Sent to '${label}'`;
    }
  }
  assertSendable(await currentAgent(context, driver, session, row), label, false, new Date());
  const multiline = /[\r\n]/.test(text);
  await driver.send(session, text, { submit: true, paste: multiline });
  return `Sent to '${label}'`;
}

/**
 * Narrow a reference to the one pane its agent runs in. A string that is not a
 * reference of the driver's own passes through for the driver to judge.
 *
 * @param {LaneDriver} driver
 * @param {string} session
 * @returns {Promise<string>}
 */
async function agentPaneRef(driver, session) {
  const fail = () => new Error("Cannot kill the agent: its reference does not name one pane");
  if (driver.id === "rex") {
    if (!isRexRef(session)) return session;
    const target = blockOnlyRef(session);
    if (!target.narrowed) throw fail();
    return target.session;
  }
  if (driver.id === "tmux") return paneOnlyRef(session).session;
  if (driver.id === "herdr") {
    const { decodeRef, encodeRef } = await import("../drivers/herdr.mjs");
    let ref;
    try {
      ref = decodeRef(session);
    } catch {
      return session;
    }
    if (!ref.paneId) throw fail();
    return encodeRef({ ...ref, kind: "pane" });
  }
  if (driver.id === "tuios") {
    const { decodeRef, encodeRef } = await import("../drivers/tuios.mjs");
    let ref;
    try {
      ref = decodeRef(session);
    } catch {
      return session;
    }
    if (!ref.windowId) throw fail();
    return encodeRef({ ...ref, kind: "pane", paneIds: undefined });
  }
  return session;
}

/**
 * End the row's agent by closing its pane, so the rest of its tab, window or
 * workspace stays.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @returns {Promise<string>}
 */
async function kill(context, mux, row) {
  const { driver, session } = await livePane(await driverOf(context, mux, row), row);
  const target = await agentPaneRef(driver, session);
  if (await driver.isCurrent(target)) {
    throw new Error("Cannot kill the pane this dashboard runs in");
  }
  await driver.close(target);
  return `Killed the agent in '${labelOf(row)}'`;
}

/**
 * Open a web address in the user's browser.
 *
 * @param {Context} context
 * @param {string} address
 * @returns {Promise<void>}
 */
async function browse(context, address) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error("The address is not a web address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The address is not a web address");
  }
  const href = url.href;
  const os = context.local.os;
  const argv =
    os === "macos"
      ? ["open", href]
      : os === "windows"
        ? ["rundll32", "url.dll,FileProtocolHandler", href]
        : ["xdg-open", href];
  /** @type {{ code: number, stdout: string, stderr: string }} */
  let res;
  try {
    res = await context.local.exec(argv, { timeoutMs: OPEN_TIMEOUT_MS });
  } catch (err) {
    throw new Error(`Failed to open browser: ${plain(err instanceof Error ? err.message : err)}`);
  }
  if (res.code !== 0) {
    throw new Error(`Failed to open browser: ${plain(res.stderr) || `${argv[0]} exited with status ${res.code}`}`);
  }
}

/**
 * @param {Context} context
 * @param {Row} row
 * @param {boolean} checks
 * @returns {Promise<string>}
 */
async function openPr(context, row, checks) {
  const pr = /** @type {{ number?: number, url?: string } | null | undefined} */ (
    /** @type {any} */ (row).pr
  );
  if (!pr) throw new Error("No PR found for selected item");
  if (typeof pr.url !== "string" || pr.url.length === 0) throw new Error("PR URL not available yet");
  const address = checks ? `${pr.url.replace(/\/+$/, "")}/checks` : pr.url;
  await browse(context, address);
  const number = Number.isInteger(pr.number) ? ` #${pr.number}` : "";
  return checks ? `Opened checks for PR${number}` : `Opened PR${number}`;
}

/**
 * Carry out one dashboard action on a row. Returns a short status for the
 * footer, or nothing. Throws an `Error` whose message says why it failed.
 *
 * Actions: `jump`, `peek`, `input` (`options.event`), `send` (`options.text`),
 * `kill`, `close`, `remove` (`options.keepBranch`, `options.force`), `add`
 * (`options.branch` or `options.pr`, and `options.base`), `openPr`, `checks`, `guide`.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {string} action
 * @param {Row | null | undefined} row
 * @param {ActOptions} [options]
 * @returns {Promise<string | undefined>}
 */
export async function act(context, mux, action, row, options = {}) {
  switch (action) {
    case "jump":
      return jump(context, mux, need(row), false);
    case "peek":
      return jump(context, mux, need(row), true);
    case "input":
      return forward(context, mux, need(row), options.event);
    case "send":
      return sendPrompt(context, mux, need(row), options.text);
    case "kill":
      return kill(context, mux, need(row));
    case "close":
      return closeRow(context, mux, await driverOf(context, mux, row), need(row));
    case "remove":
      return removeRow(context, mux, await driverOf(context, mux, row), need(row), options);
    case "add":
      return addRow(context, row ?? null, options);
    case "openPr":
      return openPr(context, need(row), false);
    case "checks":
      return openPr(context, need(row), true);
    case "guide":
      try {
        await browse(context, GUIDE_URL);
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}. Guide: ${GUIDE_URL}`);
      }
      return `Opened ${GUIDE_URL}`;
    default:
      throw new Error(`Unknown action '${plain(action)}'`);
  }
}

/**
 * The recent terminal output of a row's pane, safe to draw. A row without a
 * running pane gives an empty string.
 *
 * @param {Context} context
 * @param {Row | null | undefined} row
 * @returns {Promise<string>}
 */
export async function capture(context, row) {
  const session = typeof row?.session === "string" ? row.session : "";
  if (!row || session.length === 0) return "";
  const driver = await driverOf(context, null, row);
  if (!driver) return "";
  /** @type {string} */
  let raw;
  try {
    raw = await driver.capture(session, { lines: CAPTURE_LINES, styled: true });
  } catch {
    return "";
  }
  const lines = cleanCapture(raw).split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) lines.pop();
  return lines.slice(-CAPTURE_LINES).join("\n");
}
