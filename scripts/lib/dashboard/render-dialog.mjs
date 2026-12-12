import { fg, scrollWindow } from "./render-format.mjs";
import { PLAIN, clean, clusters, spansWidth, takeWidthEnd, textWidth, truncate } from "./render-text.mjs";

/**
 * Dialogs drawn over the dashboard: help, the command palette, pickers,
 * confirmations and the row menu. A dialog arrives as plain strings; its kind
 * decides the frame those strings are set in.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").Dialog} Dialog
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 *
 * @typedef {object} Shape how one kind of dialog is laid out
 * @property {(screen: Rect, content: number) => number} width
 * @property {(screen: Rect, rows: number) => number} [height] defaults to fitting the content
 * @property {"list" | "text"} layout a list scrolls its items; text shows its lines
 * @property {"border" | "below" | "above-blank"} [footer] where the footer goes
 * @property {(frame: Frame, item: string, selected: boolean, width: number) => Span[]} [item]
 */

/**
 * @param {number} value
 * @param {number} low
 * @param {number} high
 */
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/** @type {Shape["height"]} */
const pickerHeight = (screen) => clamp(Math.floor((screen.h * 2) / 5), 10, 25);

/**
 * An item with a dimmed trailing note, such as `main (current)`.
 *
 * @type {NonNullable<Shape["item"]>}
 */
function notedItem({ palette }, item, selected) {
  const match = /^(.*\S)(\s+\([^()]*\))$/.exec(item);
  const label = selected ? fg(palette.accent, { bold: true }) : fg(palette.text);
  return match ? [[match[1], label], [match[2], fg(palette.dimmed)]] : [[item, label]];
}

/**
 * A command and its key, pushed to opposite edges.
 *
 * @type {NonNullable<Shape["item"]>}
 */
function commandItem({ palette }, item, selected, width) {
  const match = /^(.*?\S)\s{2,}(\S+)\s*$/.exec(item);
  const label = selected ? fg(palette.accent, { bold: true }) : fg(palette.text);
  if (!match) return [[item, label]];
  const name = truncate(match[1], Math.max(0, width - textWidth(match[2]) - 2));
  const gap = Math.max(1, width - textWidth(name) - textWidth(match[2]) - 1);
  return [[name, label], [" ".repeat(gap), PLAIN], [match[2], fg(palette.dimmed)]];
}

/**
 * A checkbox, a name and the reason it is listed.
 *
 * @type {NonNullable<Shape["item"]>}
 */
function checkItem(frame, item, selected, width) {
  const match = /^\[([ x])\] (.*)$/.exec(item);
  if (!match) return notedItem(frame, item, selected, width);
  const { palette } = frame;
  const box = match[1] === "x" ? fg(palette.success) : fg(palette.dimmed);
  return [[`[${match[1]}]`, box], [" ", PLAIN], ...notedItem(frame, match[2], selected, width)];
}

/** @type {Record<string, Shape>} */
const SHAPES = {
  columns: { layout: "list", width: () => 42, item: checkItem },
  warnings: { layout: "text", width: (_screen, content) => Math.max(36, content + 4) },
  help: { layout: "text", footer: "border", width: (_screen, content) => Math.max(44, content + 3) },
  palette: {
    layout: "list",
    width: (screen) => clamp(Math.floor((screen.w * 3) / 5), 40, 70),
    height: pickerHeight,
    item: commandItem,
  },
  add: {
    layout: "list",
    footer: "above-blank",
    width: (screen) => clamp(Math.floor((screen.w * 3) / 5), 44, 80),
    height: pickerHeight,
  },
  base: { layout: "list", width: (screen) => clamp(Math.floor(screen.w / 2), 44, 60), height: pickerHeight },
  project: { layout: "list", width: (screen) => clamp(Math.floor(screen.w / 2), 36, 60), height: pickerHeight },
  sweep: { layout: "list", width: (_screen, content) => Math.max(44, content + 6), item: checkItem },
  menu: { layout: "list", width: (_screen, content) => clamp(content + 6, 24, 48), item: commandItem },
  sort: { layout: "list", width: (_screen, content) => clamp(content + 6, 24, 48), item: commandItem },
  kill: { layout: "text", width: (_screen, content) => Math.max(34, content + 4) },
  close: { layout: "text", width: (_screen, content) => Math.max(34, content + 4) },
  remove: { layout: "text", width: (_screen, content) => Math.max(44, content + 4) },
};

/** @type {Shape} */
const FALLBACK_SHAPE = { layout: "list", width: (_screen, content) => Math.max(40, content + 6) };

/** A footer that says any key closes the dialog; a click on it closes it too. */
const DISMISS = /^any key\b/;

const KEY_NAMES = new Set(["Enter", "Esc", "Tab", "Up", "Down", "Left", "Right", "Backspace", "Delete"]);

/**
 * The key event a footer token stands for, if it names exactly one.
 *
 * @param {string} key such as `y`, `Enter`, `^b` or `Space`
 * @returns {string | null}
 */
function pressFor(key) {
  if (key === "Space") return " ";
  if (/^\^[a-z]$/.test(key)) return `Ctrl+${key[1]}`;
  if (KEY_NAMES.has(key) || /^(Ctrl|Alt|Shift)\+\S+$/.test(key)) return key;
  return [...key].length === 1 ? key : null;
}

/**
 * Draw an action row such as `Enter run  Esc cancel`: keys stand out, and
 * each action can be clicked.
 *
 * @param {Frame} frame
 * @param {number} x
 * @param {number} y
 * @param {string} footer
 * @param {number} limit
 */
function drawActions(frame, x, y, footer, limit) {
  const { canvas, palette, hits } = frame;
  let column = x;
  for (const [at, action] of footer.split(/\s{2,}/).filter(Boolean).entries()) {
    if (at > 0) column = canvas.text(column, y, "  ", PLAIN, limit);
    const start = column;
    const space = action.indexOf(" ");
    const key = space === -1 ? action : action.slice(0, space);
    const press = space === -1 ? null : pressFor(key);
    if (press === null) {
      column = canvas.text(column, y, action, fg(palette.dimmed), limit);
      if (DISMISS.test(action) && column > start) hits.push({ x: start, y, w: column - start, h: 1, action: "key", value: "Esc" });
      continue;
    }
    column = canvas.text(column, y, key, fg(palette.text, { bold: true }), limit);
    column = canvas.text(column, y, action.slice(space), fg(palette.dimmed), limit);
    if (column > start) hits.push({ x: start, y, w: column - start, h: 1, action: "key", value: press });
  }
}

/**
 * One line of dialog text. Help lines read `key · description`; in a removal
 * warning, the lines about lost work stand out.
 *
 * @param {Frame} frame
 * @param {Dialog} dialog
 * @param {string} line
 * @param {number} at
 * @returns {Span[]}
 */
function textLine({ palette }, dialog, line, at) {
  const help = /^(.*?)(\s+·\s+)(.*)$/.exec(line);
  if (dialog.kind === "help" && help) {
    return [[help[1], fg(palette.keycap)], [help[2], fg(palette.helpMuted)], [help[3], fg(palette.text)]];
  }
  if (at === 0) return [[line, fg(palette.text)]];
  if (dialog.kind === "remove" && /uncommitted|working/i.test(line)) return [[line, fg(palette.danger)]];
  return [[line, fg(palette.dimmed)]];
}

/**
 * @typedef {{ x: number, y: number, above?: number }} Anchor where a menu opens, and the row to open above when it cannot open below
 */

/**
 * @param {Rect} screen
 * @param {number} width
 * @param {number} height
 * @param {Anchor | null} anchor top-left corner to open at; centered when null
 * @returns {Rect}
 */
function place(screen, width, height, anchor) {
  const w = Math.min(width, screen.w);
  const h = Math.min(height, screen.h);
  if (!anchor) return { x: screen.x + Math.floor((screen.w - w) / 2), y: screen.y + Math.floor((screen.h - h) / 2), w, h };
  const below = anchor.y + h <= screen.y + screen.h;
  return {
    x: clamp(anchor.x, screen.x, screen.x + screen.w - w),
    y: clamp(below || anchor.above === undefined ? anchor.y : anchor.above - h, screen.y, screen.y + screen.h - h),
    w,
    h,
  };
}

/**
 * Draw the open dialog over the screen, which recedes behind it.
 *
 * @param {Frame} frame
 * @param {Rect} screen
 * @param {{ x: number, y: number } | null} rowAnchor where the selected row is, for the row menu
 */
export function drawDialog(frame, screen, rowAnchor) {
  const { state, canvas, palette, hits } = frame;
  const dialog = /** @type {Dialog} */ (state.dialog);
  const shape = Object.hasOwn(SHAPES, dialog.kind) ? SHAPES[dialog.kind] : FALLBACK_SHAPE;
  const all = (Array.isArray(dialog.lines) ? dialog.lines : []).map(clean);
  if (dialog.kind === "remove" && all[1] && textWidth(all[1]) > screen.w - 4) {
    const space = Math.max(0, screen.w - 4);
    const left = Math.floor(space / 2);
    all[1] = truncate(all[1], left) + takeWidthEnd(all[1], space - left);
  }
  if (dialog.kind === "warnings") {
    const message = all.shift() ?? "";
    let line = "";
    let used = 0;
    for (const { text, width } of clusters(message)) {
      if (used && used + width > screen.w - 4) {
        all.push(line);
        line = "";
        used = 0;
      }
      line += text;
      used += width;
    }
    all.push(line);
  }
  const items = (Array.isArray(dialog.items) ? dialog.items : []).map(clean);
  const footer = clean(dialog.footer);
  const title = clean(dialog.title);
  const hasQuery = typeof dialog.query === "string";

  // The add dialog names its base branch on the bottom border.
  const base = dialog.kind === "add" ? all.find((line) => line.startsWith("Base: ")) : undefined;
  const lines = base === undefined ? all : all.filter((line) => line !== base);
  const footerPlace = footer === "" ? null : (shape.footer ?? "below");
  const bottom = footerPlace === "border" ? footer : base;

  const content = Math.max(0, textWidth(title), textWidth(footer), ...lines.map(textWidth), ...items.map(textWidth));
  // Rows kept above the list for the query, and below it for the footer.
  const headRows = (hasQuery ? 2 : 0) + (footerPlace === "border" ? 1 : 0);
  let footRows = 0;
  if (footerPlace === "below") footRows = shape.layout === "list" || lines.length > 1 ? 2 : 1;
  else if (footerPlace !== null) footRows = 2;
  const hints = dialog.kind === "add" ? lines : [];
  const preface = dialog.kind === "add" ? [] : lines;
  const natural = 2 + headRows + footRows + hints.length + preface.length + items.length;

  /** @type {Anchor | null} */
  let anchor = null;
  if (dialog.kind === "menu") {
    if (Number.isFinite(dialog.x) && Number.isFinite(dialog.y)) anchor = { x: Number(dialog.x), y: Number(dialog.y) };
    else if (rowAnchor) anchor = { x: rowAnchor.x, y: rowAnchor.y + 1, above: rowAnchor.y };
  }
  const area = place(screen, shape.width(screen, content), shape.height?.(screen, natural) ?? natural, anchor);
  if (area.w < 4 || area.h < 3) return;

  canvas.restyle(screen, { dim: true });
  canvas.clear(area);
  canvas.box(area, {
    rounded: true,
    style: fg(palette.helpBorder),
    title: title === "" ? undefined : [[` ${title} `, fg(palette.header, { bold: true })]],
    bottom: bottom ? [[` ${bottom} `, fg(palette.dimmed)]] : undefined,
  });

  const left = area.x + 1;
  const limit = area.x + area.w - 1;
  const width = area.w - 2;
  const bottomRow = area.y + area.h - 1;
  let top = area.y + 1 + headRows;
  let end = bottomRow - footRows;

  if (hasQuery) {
    const query = clean(dialog.query);
    canvas.text(left, area.y + 1, ` /${query}_`, fg(query === "" ? palette.dimmed : palette.text), limit);
  }
  if (footerPlace === "below") drawActions(frame, left + 1, bottomRow - 1, footer, limit);
  else if (footerPlace === "above-blank") drawActions(frame, left + 1, bottomRow - 2, footer, limit);
  else if (footerPlace === "border" && DISMISS.test(footer)) {
    hits.push({ x: area.x + 2, y: bottomRow, w: textWidth(footer), h: 1, action: "key", value: "Esc" });
  }
  for (const hint of hints.slice().reverse()) {
    if (end - 1 < top) break;
    end -= 1;
    canvas.text(left + 1, end, hint, fg(palette.dimmed), limit);
  }
  for (const [at, line] of preface.entries()) {
    if (top >= end) break;
    canvas.spans(left + 1, top, textLine(frame, dialog, line, at), limit);
    top += 1;
  }

  const visible = Math.max(0, end - top);
  const selected = clamp(Math.floor(Number(dialog.index) || 0), 0, Math.max(0, items.length - 1));
  const first = scrollWindow(selected, items.length, visible);
  const draw = shape.item ?? notedItem;
  for (let at = first; at < Math.min(items.length, first + visible); at += 1) {
    const y = top + at - first;
    const spans = draw(frame, items[at], at === selected, width - 2);
    if (at === selected) canvas.text(left, y, ">", fg(palette.accent, { bold: true }), limit);
    canvas.spans(left + 2, y, spansWidth(spans) > width - 2 ? [[truncate(items[at], width - 2), spans[0][1]]] : spans, limit);
    hits.push({ x: left, y, w: width, h: 1, action: "item", value: at });
  }
}
