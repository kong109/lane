import { createCanvas } from "./render-canvas.mjs";
import { drawDialog } from "./render-dialog.mjs";
import { drawDiff } from "./render-diff.mjs";
import { dashboardHints, drawFilterPrompt, drawHints, drawInputPrompt, drawStatus } from "./render-footer.mjs";
import { drawPreview, drawTabs, drawWorktreePreview } from "./render-panels.mjs";
import { drawPinnedPreview, drawPromptOverlay } from "./render-prompts.mjs";
import { shownPin } from "./prompt-overlay.mjs";
import { drawTable } from "./render-table.mjs";
import { clean } from "./render-text.mjs";
import { SPINNER_FRAMES, iconsFor, paletteFor } from "./render-theme.mjs";

/**
 * @typedef {import("./render-format.mjs").State} State
 * @typedef {import("./render-format.mjs").Hit} Hit
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 */

const SPINNER_MS = 80;
const DEFAULT_PREVIEW_SIZE = 60;
/** Below these sizes the preview gives its space to the table. */
const MIN_PREVIEW_HEIGHT = 3;
const MIN_PREVIEW_WIDTH = 20;
const MIN_TABLE_WIDTH = 30;

/**
 * Split the area between the table and the preview by the preview's share.
 *
 * @param {State} state
 * @param {Rect} content
 * @returns {{ table: Rect, preview: Rect | null }}
 */
function contentAreas(state, content) {
  const configured = Number(state.previewSize ?? state.config?.preview_size);
  const share = Math.min(90, Math.max(10, Number.isFinite(configured) ? configured : DEFAULT_PREVIEW_SIZE)) / 100;

  if (state.config?.layout === "side_by_side") {
    const width = Math.round(content.w * share);
    if (width >= MIN_PREVIEW_WIDTH && content.w - width >= MIN_TABLE_WIDTH) {
      return { table: { ...content, x: content.x + width, w: content.w - width }, preview: { ...content, w: width } };
    }
  }
  const height = Math.round(content.h * share);
  if (height < MIN_PREVIEW_HEIGHT || content.h - height < 2) return { table: content, preview: null };
  return {
    table: { ...content, h: content.h - height },
    preview: { ...content, y: content.y + content.h - height, h: height },
  };
}

/**
 * @param {Frame} frame
 * @param {Rect} screen
 * @returns {{ pageSize: number, anchor: { x: number, y: number } | null }}
 */
function drawDashboard(frame, screen) {
  const { state } = frame;
  const header = { ...screen, h: Math.min(2, screen.h) };
  const footer = { ...screen, y: screen.y + screen.h - 1, h: screen.h > 2 ? 1 : 0 };
  const content = { ...screen, y: screen.y + header.h, h: Math.max(0, screen.h - header.h - footer.h) };

  drawTabs(frame, header);
  const { table, preview } = contentAreas(state, content);
  const { selectedY } = drawTable(frame, table);
  const pageSize = Math.max(0, table.h - 1);
  if (preview) {
    const pin = shownPin(state);
    if (state.tab === "worktrees") drawWorktreePreview(frame, preview);
    else if (pin) drawPinnedPreview(frame, preview, pin);
    else drawPreview(frame, preview);
  }

  if (footer.h > 0 && !state.prompts) {
    if (state.mode === "input" && state.inputId && state.rows[state.index]?.id !== state.inputId) {
      drawStatus(frame, footer, `Input paused · ${state.config?.input_exit_key ?? "Esc"} exit · Agent unavailable`);
    } else if (state.mode === "input") drawInputPrompt(frame, footer);
    else if (state.mode === "filter") drawFilterPrompt(frame, footer);
    else if (clean(state.message) !== "") drawStatus(frame, footer, state.message);
    else drawHints(frame, footer, dashboardHints(frame));
  }
  return { pageSize, anchor: selectedY === null ? null : { x: table.x + 4, y: selectedY } };
}

/**
 * Keep the part of each click region that is on screen.
 *
 * @param {Hit[]} hits
 * @param {Rect} screen
 * @returns {Hit[]}
 */
function clipHits(hits, screen) {
  return hits.flatMap((hit) => {
    const x = Math.max(hit.x, screen.x);
    const y = Math.max(hit.y, screen.y);
    const w = Math.min(hit.x + hit.w, screen.x + screen.w) - x;
    const h = Math.min(hit.y + hit.h, screen.y + screen.h) - y;
    return w > 0 && h > 0 ? [{ ...hit, x, y, w, h }] : [];
  });
}

/**
 * Draw the whole screen for a dashboard state.
 *
 * Every line is exactly `width` columns of ANSI text with no newline. Text
 * from rows, captures and diffs reaches the terminal only as printable
 * characters and colors. `hits` lists the clickable regions, later ones on
 * top; `pageSize` is how many lines the scrolling view shows at once.
 *
 * @param {State} state
 * @param {number} width
 * @param {number} height
 * @returns {{ lines: string[], hits: Hit[], pageSize: number }}
 */
export function render(state, width, height) {
  const columns = Math.max(0, Math.floor(Number(width) || 0));
  const rows = Math.max(0, Math.floor(Number(height) || 0));
  const canvas = createCanvas(columns, rows);
  const tick = Number.isFinite(state.spinner) ? Number(state.spinner) : Math.floor(Date.now() / SPINNER_MS);
  /** @type {Frame} */
  const frame = {
    state,
    canvas,
    palette: paletteFor(state.theme ?? state.config?.theme),
    icons: iconsFor(state.config),
    spinner: SPINNER_FRAMES[((tick % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length],
    hits: [],
  };
  const screen = { x: 0, y: 0, w: columns, h: rows };

  let pageSize = 1;
  let anchor = null;
  if (columns > 0 && rows > 0) {
    if (state.diff) pageSize = drawDiff(frame, screen);
    else ({ pageSize, anchor } = drawDashboard(frame, screen));
    if (state.prompts) {
      frame.hits.length = 0;
      drawPromptOverlay(frame, screen);
    } else if (state.dialog) {
      // Only the dialog takes clicks while it is open.
      frame.hits.length = 0;
      drawDialog(frame, screen, anchor);
    }
  }
  return { lines: canvas.toLines(), hits: clipHits(frame.hits, screen), pageSize: Math.max(1, pageSize) };
}
