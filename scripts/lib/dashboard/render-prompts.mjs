import { agentName, fg, scrollWindow } from "./render-format.mjs";
import { clean, clusters, nameText, textWidth, truncate } from "./render-text.mjs";

/**
 * The prompt history list, timestamps on the left and the selected prompt on
 * the right, and the preview pinned at a prompt.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 * @typedef {import("./prompt-overlay.mjs").PromptEntry} PromptEntry
 */

/** Columns of `YYYY-MM-DD HH:MM`. */
const TIME_WIDTH = 16;

/** Footer actions, most needed first: the ones that do not fit are left out whole. */
const CLOSE = { text: "Esc close", press: "Esc" };
const BROWSE = [
  { text: "j/k select", press: null },
  { text: "^u/^d scroll", press: null },
];
const HINTS = [
  { text: "Enter preview", press: "Enter" },
  { text: "Shift+Enter/J jump", press: "J" },
  CLOSE,
  ...BROWSE,
];
const LOG_HINTS = [CLOSE, { text: "Log only · no pane location", press: null }, ...BROWSE];

/** @param {number | null} timestamp Unix milliseconds @returns {string} local time, or a dash */
function formatTime(timestamp) {
  const date = new Date(timestamp ?? Number.NaN);
  if (Number.isNaN(date.getTime())) return "—";
  const two = (/** @type {number} */ value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * Wrap untrusted text at spaces, breaking only words longer than a line.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
function wrapText(text, width) {
  const out = [];
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    let row = [];
    let used = 0;
    for (const cluster of clusters(clean(line))) {
      if (used + cluster.width > width && row.length > 0) {
        const space = cluster.text === " " ? row.length : row.findLastIndex((part) => part.text === " ");
        const cut = space > 0 ? space : row.length;
        out.push(row.slice(0, cut).map((part) => part.text).join(""));
        row = row.slice(cut);
        while (row[0]?.text === " ") row.shift();
        used = row.reduce((sum, part) => sum + part.width, 0);
        if (row.length === 0 && cluster.text === " ") continue;
      }
      row.push(cluster);
      used += cluster.width;
    }
    out.push(row.map((part) => part.text).join(""));
  }
  return out;
}

/** @type {WeakMap<PromptEntry, { width: number, lines: string[] }>} A frame is drawn often; a long prompt is wrapped once. */
const wrapped = new WeakMap();

/** @param {PromptEntry} entry @param {number} width */
function promptLines(entry, width) {
  let cached = wrapped.get(entry);
  if (cached?.width !== width) wrapped.set(entry, (cached = { width, lines: wrapText(entry.text, width) }));
  return cached.lines;
}

/**
 * @param {Frame} frame
 * @param {Rect} area
 */
export function drawPromptOverlay(frame, area) {
  const { state, canvas, palette, hits } = frame;
  const overlay = state.prompts;
  if (!overlay) return;
  const w = Math.min(area.w, 112, Math.max(58, Math.round(area.w * 0.8)));
  const h = Math.min(area.h, 34, Math.max(6, Math.floor(area.h * 0.65)));
  const screen = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.ceil((area.h - h) / 2), w, h };
  canvas.restyle(area, { dim: true });
  canvas.clear(screen);

  const entries = overlay.history?.entries ?? [];

  const row = overlay.row;
  const location = [row.sessionName, row.tabName].map(nameText).filter(Boolean).join(" / ");
  const name = location || agentName(row);
  const count = entries.length ? ` ${overlay.index + 1}/${entries.length} ` : "";
  const title = truncate(` Prompt history: ${name} `, Math.max(0, w - count.length - 3));
  canvas.box(screen, {
    rounded: true,
    style: fg(palette.helpBorder),
    title: [[title, fg(palette.header, { bold: true })]],
    right: count ? [[count, fg(palette.dimmed)]] : undefined,
  });

  const left = screen.x + 2;
  const limit = screen.x + screen.w - 1;
  const top = screen.y + 1;
  const footerY = screen.y + screen.h - 2;
  const failed = entries.length > 0 && overlay.error !== "";
  const rows = Math.max(0, footerY - top - (failed ? 1 : 0));

  if (entries.length === 0) {
    const text = overlay.error || (overlay.history ? "No prompts found for this agent." : "Loading prompt history…");
    const style = fg(overlay.error ? palette.danger : palette.dimmed);
    wrapText(text, Math.max(1, limit - left - 1))
      .slice(0, rows)
      .forEach((line, at) => canvas.text(left, top + at, line, style, limit));
  } else {
    const first = scrollWindow(overlay.index, entries.length, rows);
    for (let at = first; at < Math.min(entries.length, first + rows); at += 1) {
      const y = top + at - first;
      const selected = at === overlay.index;
      const style = selected ? fg(palette.accent, { bold: true }) : fg(palette.dimmed);
      if (selected) canvas.text(left - 1, y, ">", style, limit);
      canvas.text(left, y, formatTime(entries[at].timestamp), style, limit);
      hits.push({ x: screen.x + 1, y, w: TIME_WIDTH + 2, h: 1, action: "promptItem", value: at });
    }

    const divider = left + TIME_WIDTH + 1;
    for (let y = top; y < top + rows; y += 1) canvas.text(divider, y, "│", fg(palette.border), limit);
    const x = divider + 2;
    const width = Math.max(1, limit - x - 1);
    const lines = promptLines(entries[overlay.index], width);
    const max = Math.max(0, lines.length - rows);
    const start = Math.min(overlay.scroll, max);
    lines.slice(start, start + rows).forEach((line, at) => canvas.text(x, top + at, line, fg(palette.text), limit));
    hits.push({ x, y: top, w: width, h: rows, action: "promptText", value: { page: rows, max } });
    if (max > 0) {
      canvas.text(x, screen.y + screen.h - 1, ` lines ${start + 1}-${start + rows} of ${lines.length} `, fg(palette.dimmed), limit);
    }
    if (failed) canvas.text(left, footerY - 1, overlay.error, fg(palette.danger), limit);
  }

  let x = left;
  const selected = entries[overlay.index];
  const hints = !selected ? [CLOSE] : selected.line === null ? LOG_HINTS : HINTS;
  for (const { text, press } of hints) {
    if (x + textWidth(text) > limit) break;
    if (press !== null) hits.push({ x, y: footerY, w: textWidth(text), h: 1, action: "promptKey", value: press });
    x = canvas.text(x, footerY, text, fg(palette.dimmed), limit) + 2;
  }
}

/**
 * Draw the history in the preview's place, from the line the pin is at.
 *
 * @param {Frame} frame
 * @param {Rect} area
 * @param {import("./prompt-overlay.mjs").PromptPin} pin
 */
export function drawPinnedPreview(frame, area, pin) {
  const { state, canvas, palette, hits } = frame;
  if (area.w < 2 || area.h < 2) return;
  const style = fg(palette.accent, { bold: true });
  canvas.box(area, { style: fg(palette.accent), title: [[` History: ${agentName(state.rows[state.index])} · Esc live `, style]] });
  pin.lines
    .slice(pin.top, pin.top + area.h - 2)
    .forEach((spans, at) => canvas.spans(area.x + 1, area.y + 1 + at, spans, area.x + area.w - 1));
  hits.push({ ...area, action: "preview" });
}
