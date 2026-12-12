import { PLAIN, clean, clusters, spansWidth } from "./render-text.mjs";

/**
 * A grid of terminal cells. Views draw into it and overlays draw over them;
 * it then becomes one ANSI string per row. A wide glyph owns two cells, and
 * the grid never leaves half of one behind.
 *
 * @typedef {import("./render-text.mjs").Style} Style
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-text.mjs").Color} Color
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect
 * @typedef {ReturnType<typeof createCanvas>} Canvas
 * @typedef {{ style?: Style, rounded?: boolean, title?: Span[], right?: Span[], bottom?: Span[] }} BoxOptions
 */

/** Marks the second cell of a wide glyph. */
const CONTINUATION = "";

const SQUARE = { topLeft: "┌", topRight: "┐", bottomLeft: "└", bottomRight: "┘" };
const ROUNDED = { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯" };

/** @type {WeakMap<Style, string>} */
const sgrCache = new WeakMap();

/**
 * @param {Color} color
 * @param {boolean} background
 * @returns {string}
 */
function colorCode(color, background) {
  if (Array.isArray(color)) return `${background ? 48 : 38};2;${color[0]};${color[1]};${color[2]}`;
  if (color < 8) return String((background ? 40 : 30) + color);
  if (color < 16) return String((background ? 100 : 90) + color - 8);
  return `${background ? 48 : 38};5;${color}`;
}

/**
 * @param {Style} style
 * @returns {string} SGR parameters, empty for the terminal default
 */
function sgr(style) {
  let code = sgrCache.get(style);
  if (code !== undefined) return code;
  const parts = [];
  if (style.bold) parts.push("1");
  if (style.dim) parts.push("2");
  if (style.italic) parts.push("3");
  if (style.underline) parts.push("4");
  if (style.reverse) parts.push("7");
  if (style.fg !== undefined) parts.push(colorCode(style.fg, false));
  if (style.bg !== undefined) parts.push(colorCode(style.bg, true));
  code = parts.join(";");
  sgrCache.set(style, code);
  return code;
}

/**
 * @param {number} width
 * @param {number} height
 */
export function createCanvas(width, height) {
  const chars = Array.from({ length: height }, () => Array(width).fill(" "));
  /** @type {Style[][]} */
  const styles = Array.from({ length: height }, () => Array(width).fill(PLAIN));

  /**
   * Blank the other half of a wide glyph before one of its cells is replaced.
   *
   * @param {number} x
   * @param {number} y
   */
  function release(x, y) {
    const row = chars[y];
    if (row[x] === CONTINUATION) row[x - 1] = " ";
    else if (row[x + 1] === CONTINUATION) row[x + 1] = " ";
  }

  /**
   * @param {number} x
   * @param {number} y
   * @param {string} glyph
   * @param {number} glyphWidth
   * @param {Style} style
   */
  function set(x, y, glyph, glyphWidth, style) {
    for (let i = 0; i < glyphWidth; i += 1) {
      release(x + i, y);
      chars[y][x + i] = i === 0 ? glyph : CONTINUATION;
      styles[y][x + i] = style;
    }
  }

  /**
   * Draw text from `x`, clipped at `limit`. A wide glyph that would cross the
   * limit is replaced by a space, never drawn in half.
   *
   * @param {number} x
   * @param {number} y
   * @param {unknown} value untrusted text
   * @param {Style} [style]
   * @param {number} [limit] first column not drawn
   * @returns {number} the column after the text
   */
  function text(x, y, value, style = PLAIN, limit = width) {
    const end = Math.min(limit, width);
    if (y < 0 || y >= height) return x;
    let column = x;
    for (const cluster of clusters(clean(value))) {
      if (cluster.width === 0) {
        const lead = chars[y][column - 1] === CONTINUATION ? column - 2 : column - 1;
        if (lead >= Math.max(x, 0) && lead < end) chars[y][lead] += cluster.text;
        continue;
      }
      if (column + cluster.width > end) {
        for (; column < end; column += 1) if (column >= 0) set(column, y, " ", 1, style);
        break;
      }
      if (column >= 0) set(column, y, cluster.text, cluster.width, style);
      column += cluster.width;
    }
    return column;
  }

  /**
   * @param {number} x
   * @param {number} y
   * @param {Span[]} list
   * @param {number} [limit]
   * @returns {number} the column after the spans
   */
  function spans(x, y, list, limit = width) {
    let column = x;
    for (const [value, style] of list) column = text(column, y, value, style, limit);
    return column;
  }

  /**
   * @param {Rect} rect
   * @param {(x: number, y: number) => void} visit
   */
  function each(rect, visit) {
    const right = Math.min(width, rect.x + rect.w);
    const bottom = Math.min(height, rect.y + rect.h);
    for (let y = Math.max(0, rect.y); y < bottom; y += 1) {
      for (let x = Math.max(0, rect.x); x < right; x += 1) visit(x, y);
    }
  }

  /**
   * @param {Rect} rect
   * @param {Style} [style]
   */
  function clear(rect, style = PLAIN) {
    each(rect, (x, y) => set(x, y, " ", 1, style));
  }

  /**
   * Layer attributes over what is already drawn, keeping the glyphs.
   *
   * @param {Rect} rect
   * @param {Style} change
   */
  function restyle(rect, change) {
    /** @type {Map<Style, Style>} */
    const merged = new Map();
    each(rect, (x, y) => {
      const before = styles[y][x];
      let after = merged.get(before);
      if (!after) merged.set(before, (after = { ...before, ...change }));
      styles[y][x] = after;
    });
  }

  /**
   * Draw a border with optional titles set into it.
   *
   * @param {Rect} rect
   * @param {BoxOptions} [options]
   */
  function box(rect, options = {}) {
    const { x, y, w, h } = rect;
    if (w < 2 || h < 2) return;
    const style = options.style ?? PLAIN;
    const corners = options.rounded ? ROUNDED : SQUARE;
    const right = x + w - 1;
    const bottom = y + h - 1;
    text(x, y, corners.topLeft + "─".repeat(w - 2) + corners.topRight, style);
    text(x, bottom, corners.bottomLeft + "─".repeat(w - 2) + corners.bottomRight, style);
    for (let row = y + 1; row < bottom; row += 1) {
      text(x, row, "│", style);
      text(right, row, "│", style);
    }
    if (options.right) {
      const cleaned = options.right.map(([value, spanStyle]) => /** @type {Span} */ ([clean(value), spanStyle]));
      spans(Math.max(x + 1, right - spansWidth(cleaned)), y, cleaned, right);
    }
    if (options.title) spans(x + 1, y, options.title, right);
    if (options.bottom) spans(x + 1, bottom, options.bottom, right);
  }

  /** @returns {string[]} one ANSI string per row, each exactly `width` columns */
  function toLines() {
    return chars.map((row, y) => {
      let line = "";
      let current = "";
      for (let x = 0; x < width; x += 1) {
        if (row[x] === CONTINUATION) continue;
        const code = sgr(styles[y][x]);
        if (code !== current) {
          line += code === "" ? "\x1b[0m" : `\x1b[0;${code}m`;
          current = code;
        }
        line += row[x];
      }
      return current === "" ? line : `${line}\x1b[0m`;
    });
  }

  return { width, height, text, spans, clear, restyle, box, toLines };
}
