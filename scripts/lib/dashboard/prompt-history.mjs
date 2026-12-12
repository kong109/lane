/**
 * The user's recent prompts to one live agent, placed in its pane's retained scrollback where the
 * pane still shows them.
 *
 * The pane says where each prompt is. The agent's own conversation record, found through the
 * process in that pane, says when it was sent, what a collapsed paste held and which prompts the
 * pane no longer shows. A prompt the record cannot vouch for keeps its on-screen text and has no
 * timestamp; one the pane does not show has no line.
 */
import { stripVTControlCharacters } from "node:util";
import { CAPTURE_LINES, cleanCapture } from "./actions.mjs";
import { knownKind, rexCall, rexTarget } from "./data-rex.mjs";
import { tmuxCall, tmuxTarget } from "./data-tmux.mjs";
import { PROMPT_HELPER_SCRIPT } from "./prompt-history-helper.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("./data.mjs").Row} Row
 * @typedef {{ line: number | null, text: string, timestamp: number | null }} PromptEntry
 * @typedef {{ preview: string, entries: PromptEntry[] }} PromptHistory
 * @typedef {{ text: string, timestamp: number | null }} PromptEvent one user prompt as the agent recorded it
 * @typedef {{ text: string, shaded: boolean, lastBrightColumn: number }} ScreenRow
 * @typedef {{ line: number, text: string, looksLikeMenuChoice: boolean }} Shown
 */

const PROMPT_LINES = 8000;
const TIMEOUT_MS = 15_000;
const MAX_TEXT = 20_000;
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;
const WRAP_MARGIN = 6;
/** The fewest characters, spaces aside, that let a cut-off prompt stand for a longer one. */
const MIN_PARTIAL = 24;

const MARKERS = Object.freeze({ claude: ["❯"], codex: ["›"] });
const ANY_MARKER = Object.freeze(["❯", "›"]);
const RULE = /^\s*[─━]{4,}/;
const TOOL_ROW = /^\s*[⎿└]|\(ctrl\+o to expand\)$/;
const MENU_ITEM = /^\d+\.\s/;
const MENU_SIBLING = /^\s+\d+\.\s/;
/** What a CLI draws in place of text it holds back, with all spaces removed. */
const HELD_BACK = /\[(?:Pastedtext|PastedContent|Image|\.\.\.Truncatedtext)[^\]]*\]|(?:…|\.\.\.)\+\d+lines?(?:\([^)]*\))?(?:…|\.\.\.)?/g;

/**
 * The pane's retained scrollback, styled and safe to draw, one line per physical row. Blank rows
 * stay, so that a line number means the same here as in the terminal.
 *
 * @param {Context} context
 * @param {Row | null | undefined} row
 * @returns {Promise<string>}
 */
export async function capturePromptPane(context, row) {
  if (!row?.mux || !row.session) return "";
  const driver = await context.driverFor(/** @type {any} */ (row.mux));
  const options = { lines: PROMPT_LINES, styled: true, physical: true };
  const rows = String(await driver.capture(row.session, options)).replace(/\r\n/g, "\n").split("\n");
  // `cleanCapture` bounds the blank cells it expands in one call to what a preview needs.
  const chunks = [];
  for (let start = 0; start < rows.length; start += CAPTURE_LINES) {
    chunks.push(cleanCapture(rows.slice(start, start + CAPTURE_LINES).join("\n")));
  }
  return chunks.join("\n");
}

/**
 * Text and style of each row. Style carries from one row to the next, as it does on a terminal.
 *
 * @param {string} preview
 * @returns {ScreenRow[]}
 */
function screenRows(preview) {
  let dim = false;
  let background = false;
  const style = (/** @type {string[]} */ codes) => {
    for (let i = 0; i < codes.length; i += 1) {
      const code = Number(codes[i].split(":")[0]);
      if (code === 0) dim = background = false;
      else if (code === 2) dim = true;
      else if (code === 22) dim = false;
      else if (code === 49) background = false;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = true;
      else if (code === 38 || code === 48) {
        if (code === 48) background = true;
        // The colour's own numbers are not style codes: 38;2;r;g;b and 38;5;n.
        if (!codes[i].includes(":")) i += codes[i + 1] === "2" ? 4 : 2;
      }
    }
  };
  return preview.split("\n").map(line => {
    let text = "";
    let shaded = false;
    let lastBrightColumn = -1;
    for (const [, codes, chunk] of line.matchAll(/\u001b\[([0-9;:]*)m|([^\u001b]+)/g)) {
      if (chunk === undefined) {
        style(codes.split(";"));
        continue;
      }
      if (background) shaded = true;
      if (!dim && chunk.trimEnd()) lastBrightColumn = text.length + chunk.trimEnd().length - 1;
      text += chunk;
    }
    return { text: text.replace(/ /g, " ").trimEnd(), shaded, lastBrightColumn };
  });
}

/**
 * Whether the marker row at `start` is the box the user is still typing in.
 *
 * @param {ScreenRow[]} rows
 * @param {number} start
 * @param {string | null | undefined} kind
 */
function isComposer(rows, start, kind) {
  const after = rows.slice(start + 1);
  // Codex draws nothing but its indented footer under the box.
  if (kind !== "claude" && after.every(row => !row.text || row.text.startsWith(" "))) return true;
  // Claude draws a rule above and below it.
  if (kind === "codex") return false;
  const above = rows.slice(0, start).findLast(row => row.text);
  const below = after.find(row => row.text && (RULE.test(row.text) || !row.text.startsWith(" ")));
  return RULE.test(above?.text ?? "") && RULE.test(below?.text ?? "");
}

/**
 * The submitted prompts a pane shows, top to bottom. A prompt starts with the CLI's marker in the
 * first column and goes on through indented rows.
 *
 * @param {string} preview
 * @param {string | null | undefined} kind
 * @returns {Shown[]}
 */
function shownPrompts(preview, kind) {
  const rows = screenRows(preview);
  const markers = MARKERS[/** @type {keyof typeof MARKERS} */ (kind)] ?? ANY_MARKER;
  const width = rows.reduce((most, row) => Math.max(most, row.text.length), 0);
  /** @type {Shown[]} */
  const found = [];
  rows.forEach((first, start) => {
    const marker = markers.find(mark => first.text.startsWith(`${mark} `));
    if (!marker || first.lastBrightColumn < marker.length || isComposer(rows, start, kind)) return;
    let text = first.text.slice(marker.length).trim();
    let blanks = "";
    for (let next = start + 1; next < rows.length; next += 1) {
      const row = rows[next];
      if (!row.text) {
        blanks += "\n";
        continue;
      }
      // A CLI that shades the prompt shades all of it.
      if (!row.text.startsWith("  ") || RULE.test(row.text) || TOOL_ROW.test(row.text) || (first.shaded && !row.shaded)) break;
      const part = row.text.slice(2);
      // A row whose first word did not fit on the row above was wrapped there, not typed there.
      const wrapped = !blanks && rows[next - 1].text.length + 1 + part.split(" ", 1)[0].length > width - WRAP_MARGIN;
      text += `${blanks}${wrapped ? " " : "\n"}${part}`;
      blanks = "";
    }
    const looksLikeMenuChoice = MENU_ITEM.test(text)
      && [rows[start - 1], rows[start + 1]].some(row => MENU_SIBLING.test(row?.text ?? ""));
    found.push({ line: start, text, looksLikeMenuChoice });
  });
  return found;
}

/** @param {string} text */
const squash = text => text.replace(/\s+/g, "");

/**
 * Whether what the pane shows can be the recorded prompt.
 *
 * @param {string} shown squashed
 * @param {{ text: string, key: string }} event `key` is the squashed text
 */
function matches(shown, { text, key }) {
  if (shown === key) return true;
  const parts = shown.split(HELD_BACK);
  if (parts.length === 1) {
    return (shown.length >= MIN_PARTIAL && key.startsWith(shown)) || (key.length >= MIN_PARTIAL && shown.startsWith(key));
  }
  if (!parts.join("")) {
    // Nothing but a placeholder is on screen, so its stated size is all there is to compare.
    const lines = /\+(\d+)lines/.exec(shown);
    const chars = /(\d+)chars/.exec(shown);
    if (lines) return text.split("\n").length > Number(lines[1]);
    return chars !== null && text.length >= Number(chars[1]);
  }
  if (!key.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const found = key.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  const last = parts[parts.length - 1];
  return key.length - last.length >= at && key.endsWith(last);
}

/**
 * One list of the prompts on screen and the recorded ones, the two paired in order, so that a
 * prompt sent twice takes two timestamps. It keeps as many pairs as any ordering allows and gives
 * them the most recent records, because a pane shows the end of a conversation. Between two pairs,
 * rows with no record are listed as newer than records with no row.
 *
 * @param {Shown[]} shown top to bottom
 * @param {PromptEvent[]} events oldest first
 * @returns {PromptEntry[]} newest first
 */
function place(shown, events) {
  const rows = [...shown].reverse();
  const recorded = [...events].reverse().map(event => ({ ...event, key: squash(event.text) }));
  const fits = rows.map(row => {
    const key = squash(row.text);
    // A prompt recorded word for word is not also taken for a longer one that starts the same.
    const exact = recorded.some(event => event.key === key);
    return recorded.map(event => (exact ? event.key === key : matches(key, event)));
  });
  const best = Array.from({ length: rows.length + 1 }, () => new Uint16Array(recorded.length + 1));
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    for (let k = recorded.length - 1; k >= 0; k -= 1) {
      best[i][k] = Math.max(best[i + 1][k], best[i][k + 1], fits[i][k] ? best[i + 1][k + 1] + 1 : 0);
    }
  }
  const pairs = (/** @type {number} */ i, /** @type {number} */ k) => fits[i][k] && best[i][k] === best[i + 1][k + 1] + 1;
  /** @type {PromptEntry[]} */
  const entries = [];
  let listed = 0;
  /** Lists the records before `end` that are not listed yet. None of them has a row. */
  const listUnplaced = (/** @type {number} */ end) => {
    for (const { text, timestamp } of recorded.slice(listed, end)) entries.push({ line: null, text, timestamp });
    listed = end;
  };
  let k = 0;
  for (let i = 0; i < rows.length; i += 1) {
    // Pass over a record only if leaving this row unpaired would lose a pair. Otherwise a row with
    // no record would push an older repeat onto the newer record's row.
    while (k < recorded.length && !pairs(i, k) && best[i][k] !== best[i + 1][k]) k += 1;
    const { line, text, looksLikeMenuChoice } = rows[i];
    if (k < recorded.length && pairs(i, k)) {
      listUnplaced(k);
      entries.push({ line, text: recorded[k].text, timestamp: recorded[k].timestamp });
      k += 1;
      listed = k;
    } else if (!looksLikeMenuChoice) {
      entries.push({ line, text, timestamp: null });
    }
  }
  listUnplaced(recorded.length);
  return entries;
}

/**
 * The process in the row's pane, or `null` when the multiplexer cannot say or the pane now runs a
 * different agent.
 *
 * @param {Context} context
 * @param {Row} row
 * @param {string} host
 * @returns {Promise<number | null>}
 */
async function paneProcess(context, row, host) {
  const session = /** @type {string} */ (row.session);
  if (row.mux === "rex") {
    const target = rexTarget(session);
    if (!target?.blockId) return null;
    const localPane = target.host === null;
    if (localPane !== (host === "local")) return null;
    const call = rexCall(context, target.host);
    const read = (/** @type {string} */ method) =>
      call(["block", "call", "-s", target.sessionId, "-b", /** @type {string} */ (target.blockId), method]);
    const reply = await read("process").catch(err => {
      if (!/has no method|unknown method/i.test(err.message)) throw err;
      return read("com.superlogical.terminal.process");
    });
    const running = knownKind([reply?.foreground?.argv0, reply?.foreground?.name]);
    if (running && running !== row.kind) return null;
    return reply?.foreground?.pid ?? null;
  }
  if (row.mux === "tmux") {
    const paneId = tmuxTarget(session)?.paneId;
    if (!paneId) return null;
    const args = ["display-message", "-p", "-t", paneId, "#{pane_pid}"];
    if (host === "local") return Number(await tmuxCall(context)(args)) || null;
    const io = await context.ioFor(host, "tmux");
    return Number((await io.exec(["tmux", ...args], { timeoutMs: TIMEOUT_MS })).stdout) || null;
  }
  return null;
}

/** @param {unknown} text */
function safeText(text) {
  return stripVTControlCharacters(cleanCapture(String(text)))
    .replace(BIDI_CONTROLS, "")
    .trim()
    .slice(0, MAX_TEXT);
}

/**
 * The prompts recorded for the conversation the row's agent has open, oldest first.
 *
 * @param {Context} context
 * @param {Row} row
 * @returns {Promise<PromptEvent[]>}
 */
async function recordedPrompts(context, row) {
  if (row.kind !== "claude" && row.kind !== "codex") return [];
  const host = row.host || "local";
  const pid = await paneProcess(context, row, host);
  if (!Number.isInteger(pid)) return [];
  const io = host === "local" ? context.local : await context.ioFor(host, /** @type {any} */ (row.mux));
  const request = Buffer.from(JSON.stringify({ kind: row.kind, pid }), "utf8").toString("base64");
  const res = await io.exec(["node", "-e", PROMPT_HELPER_SCRIPT, "--", request], { timeoutMs: TIMEOUT_MS });
  /** @type {PromptEvent[]} */
  const events = JSON.parse(res.stdout).events;
  return events.map(event => ({ text: safeText(event.text), timestamp: event.timestamp })).filter(event => event.text);
}

/**
 * The user's prompts to the row's agent, newest first: those the pane still holds and the others
 * its conversation record has. `line` counts rows of `preview` from zero, or is `null` for a
 * prompt the pane does not show. A timestamp is Unix milliseconds, or `null` when no record of this
 * pane's conversation vouches for one. Reading the pane can fail; failing to read the record leaves
 * the prompts on screen, without timestamps.
 *
 * @param {Context} context
 * @param {Row | null | undefined} row
 * @returns {Promise<PromptHistory>}
 */
export async function loadPromptHistory(context, row) {
  const preview = await capturePromptPane(context, row);
  if (!row?.mux || !row.session) return { preview, entries: [] };
  const events = await recordedPrompts(context, row).catch(() => []);
  const entries = place(shownPrompts(preview, row.kind), events)
    .map(entry => ({ ...entry, text: safeText(entry.text) }));
  return { preview, entries };
}
