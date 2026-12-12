import { fg } from "./render-format.mjs";
import { PLAIN, clean, fitWords, spansWidth, takeWidthEnd, textWidth } from "./render-text.mjs";

/**
 * The bottom line of every view: key hints that can be clicked, the filter
 * and input prompts, and status messages.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 *
 * @typedef {object} Hint
 * @property {string} key what the hint shows as its key
 * @property {string} [label]
 * @property {Span[]} [detail] styled text after the key, in place of a label
 * @property {string} [value] the current setting of a toggle, shown in parentheses
 * @property {boolean} [active] the toggle is away from its default
 * @property {string | null} [press] key sent on click; `null` for a hint that names several keys
 */

const HELP_WIDTH = 7;
const SEPARATOR = " │ ";

/**
 * @param {Frame} frame
 * @param {Hint} hint
 * @returns {Span[]}
 */
function hintSpans({ palette, state }, hint) {
  /** @type {Span[]} */
  const spans = [[hint.key, fg(palette.dimmed)]];
  if (hint.detail) return [...spans, [" ", PLAIN], ...hint.detail];
  const label = fg(palette.text, { bold: true });
  if (hint.value === undefined) return [...spans, [` ${hint.label}`, label]];
  const on = state.tab === "worktrees" ? palette.accent : palette.info;
  return [...spans, [` ${hint.label} `, label], [`(${clean(hint.value)})`, fg(hint.active ? on : palette.dimmed)]];
}

/**
 * Choose the hints that fit. Hints that only name keys go first, then hints
 * from the right, and the last hint goes last of all.
 *
 * @param {Span[][]} rendered
 * @param {Hint[]} hints
 * @param {number} room
 * @returns {boolean[]} which hints stay
 */
function fitHints(rendered, hints, room) {
  const keep = hints.map(() => true);
  const last = hints.length - 1;
  const order = [
    ...hints.flatMap((hint, at) => (hint.press === null ? [at] : [])),
    ...hints.flatMap((hint, at) => (hint.press !== null && at !== last ? [at] : [])).reverse(),
    last,
  ];
  const used = () => {
    const kept = rendered.filter((_, at) => keep[at]);
    return kept.reduce((sum, spans) => sum + spansWidth(spans), 0) + SEPARATOR.length * Math.max(0, kept.length - 1);
  };
  for (const at of order) {
    if (used() <= room) break;
    keep[at] = false;
  }
  return keep;
}

/**
 * Draw key hints, with help pinned to the right edge. Hints that do not fit
 * are left out whole, so the line never ends in half a hint.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 * @param {Hint[]} hints
 */
export function drawHints(frame, area, hints) {
  const { canvas, palette, hits } = frame;
  const right = area.x + area.w;
  const helpX = right - HELP_WIDTH;
  const pinned = area.w >= HELP_WIDTH + 2;
  const rendered = hints.map((hint) => hintSpans(frame, hint));
  const keep = fitHints(rendered, hints, (pinned ? helpX : right) - area.x - 2);

  let x = area.x + 2;
  let first = true;
  hints.forEach((hint, at) => {
    if (!keep[at]) return;
    if (!first) x = canvas.text(x, area.y, SEPARATOR, fg(palette.border), right);
    first = false;
    const end = canvas.spans(x, area.y, rendered[at], right);
    const press = hint.press === undefined ? hint.key : hint.press;
    if (press !== null && end > x) hits.push({ x, y: area.y, w: end - x, h: 1, action: "key", value: press });
    x = end;
  });

  if (!pinned) return;
  canvas.spans(helpX, area.y, [["?", fg(palette.dimmed)], [" Help ", fg(palette.text, { bold: true })]], right);
  hits.push({ x: helpX, y: area.y, w: HELP_WIDTH, h: 1, action: "key", value: "?" });
}

/**
 * Draw a prompt made of plain text and clickable keys.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 * @param {Array<Span | { key: string, press: string, label: string }>} parts
 */
function drawPrompt(frame, area, parts) {
  const { canvas, palette, hits } = frame;
  const right = area.x + area.w;
  let x = area.x;
  for (const part of parts) {
    if (Array.isArray(part)) {
      x = canvas.text(x, area.y, part[0], part[1], right);
      continue;
    }
    const start = x;
    x = canvas.text(x, area.y, part.key, fg(palette.dimmed), right);
    x = canvas.text(x, area.y, part.label, fg(palette.text), right);
    if (x > start) hits.push({ x: start, y: area.y, w: x - start, h: 1, action: "key", value: part.press });
  }
}

/**
 * Text being typed, cut from the left so the cursor stays in view.
 *
 * @param {unknown} value
 * @param {number} room
 * @returns {string}
 */
function typed(value, room) {
  const text = clean(value);
  return textWidth(text) <= room ? text : takeWidthEnd(text, Math.max(0, room));
}

/**
 * Draw the filter prompt.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 */
export function drawFilterPrompt(frame, area) {
  const { palette, state } = frame;
  const keycap = fg(palette.keycap);
  const tail = "  Enter accept  Esc clear";
  drawPrompt(frame, area, [
    ["  /", { ...keycap, bold: true }],
    [typed(state.filter, area.w - 4 - tail.length), fg(palette.text)],
    ["_", keycap],
    ["  ", PLAIN],
    { key: "Enter", press: "Enter", label: " accept" },
    ["  ", PLAIN],
    { key: "Esc", press: "Esc", label: " clear" },
  ]);
}

/**
 * Draw the reminder that keys are going to the agent, and how to stop.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 */
export function drawInputPrompt(frame, area) {
  const { palette, state, canvas, hits } = frame;
  const exit = clean(state.config?.input_exit_key) || "Esc";
  const right = area.x + area.w;
  let x = canvas.text(area.x, area.y, "  INPUT MODE", fg(palette.success, { bold: true }), right);
  x = canvas.text(x, area.y, "  type to send keys to agent  ", fg(palette.text), right);
  const start = x;
  x = canvas.text(x, area.y, exit, fg(palette.keycap), right);
  x = canvas.text(x, area.y, " exit", fg(palette.text), right);
  if (x > start) hits.push({ x: start, y: area.y, w: x - start, h: 1, action: "key", value: exit });
}

/**
 * Draw the comment being written to an agent about a hunk.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 * @param {string} comment
 */
export function drawCommentPrompt(frame, area, comment) {
  const { palette } = frame;
  const border = fg(palette.border);
  const lead = "  Enter Send │ Esc Cancel  │ ";
  const text = typed(comment, area.w - lead.length - 1);
  drawPrompt(frame, area, [
    ["  ", PLAIN],
    { key: "Enter", press: "Enter", label: " Send" },
    [SEPARATOR, border],
    { key: "Esc", press: "Esc", label: " Cancel" },
    ["  │ ", border],
    ...(text === ""
      ? /** @type {Span[]} */ ([["|", fg(palette.text)], ["Type your comment...", fg(palette.dimmed)]])
      : /** @type {Span[]} */ ([[text, fg(palette.text)], ["|", fg(palette.text)]])),
  ]);
}

/**
 * Draw a status message in place of the hints.
 *
 * @param {Frame} frame
 * @param {Rect} area one row
 * @param {unknown} message
 */
export function drawStatus(frame, area, message) {
  const text = fitWords(clean(message), Math.max(0, area.w - 2));
  frame.canvas.text(area.x, area.y, `  ${text}`, fg(frame.palette.text), area.x + area.w);
}

/**
 * The hints of the dashboard, for the active tab.
 *
 * @param {Frame} frame
 * @returns {Hint[]}
 */
export function dashboardHints({ state }) {
  const filter = clean(state.filter);
  /** @type {Hint[]} */
  const filtering = filter === "" ? [] : [{ key: "/", label: "Filter", value: filter, active: true }];
  if (state.tab === "worktrees") {
    return [
      { key: "Enter", label: "Open" },
      { key: "a", label: "Add" },
      { key: "r", label: "Remove" },
      { key: "R", label: "Sweep" },
      { key: "c", label: "Close window" },
      { key: "o", label: "PR" },
      { key: "1-9", label: "Jump", press: null },
      { key: "s", label: "Sort", value: state.worktreeSort ?? "natural", active: true },
      { key: "p", label: "Project", ...(state.project ? { value: state.project, active: true } : {}) },
      ...filtering,
      { key: "Tab", label: "Agents" },
      { key: "q", label: "Quit" },
    ];
  }
  const sort = state.sort ?? state.config?.sort_mode ?? "priority";
  return [
    { key: "i", label: "Input" },
    { key: "d", label: "Diff" },
    { key: "o", label: "PR" },
    { key: "1-9", label: "Jump", press: null },
    { key: "s", label: "Sort", value: sort, active: true },
    { key: "F", label: "Scope", value: state.sessionOnly ? "session" : "all", active: Boolean(state.sessionOnly) },
    { key: "f", label: "Stale", value: state.hideStale ? "hidden" : "shown", active: Boolean(state.hideStale) },
    ...filtering,
    { key: "Tab", label: "Worktrees" },
    { key: "q", label: "Quit" },
  ];
}
