/**
 * Text primitives for the dashboard renderer: making untrusted strings safe to
 * draw, measuring them in terminal columns, and reading SGR colors out of
 * captured output.
 *
 * @typedef {[number, number, number] | number} Color RGB triple, or an ANSI palette index 0-255
 * @typedef {{ fg?: Color, bg?: Color, bold?: boolean, dim?: boolean, italic?: boolean, underline?: boolean, reverse?: boolean }} Style
 * @typedef {[text: string, style: Style]} Span
 * @typedef {{ text: string, width: number }} Cluster one grapheme and the columns it occupies
 */

/** @type {Style} */
export const PLAIN = Object.freeze({});

const TAB = "    ";

// Controls, format characters (bidi overrides, zero-width space, BOM), lone
// surrogates and line separators. ZWNJ and ZWJ stay: emoji sequences need them.
const UNSAFE = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;

const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
const ZERO_WIDTH = /^[\p{M}\u200C\u200D]/u;
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}/u;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

/** East Asian Wide and Fullwidth ranges that are not emoji. */
const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x17000, 0x18cff],
  [0x1aff0, 0x1b2ff],
  [0x1f200, 0x1f202],
  [0x1f210, 0x1f23b],
  [0x1f240, 0x1f248],
  [0x1f250, 0x1f251],
  [0x20000, 0x3fffd],
];

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// CSI, OSC, the string controls (DCS, SOS, PM, APC), then any other two-byte
// escape. String bodies stop at a newline so a broken one cannot eat the rest.
const ESCAPE =
  /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[PX^_][^\x1b\n]*(?:\x1b\\)?|[ -/]*[0-~])/g;

/**
 * @param {string} text
 * @returns {string} the text with every escape sequence removed
 */
export function stripAnsi(text) {
  return text.replace(ESCAPE, "");
}

/**
 * Make one line of untrusted text safe to draw. Escape sequences go whole,
 * then every remaining control character, so nothing can reach the terminal
 * as a control.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function clean(value) {
  if (value === null || value === undefined) return "";
  return stripAnsi(String(value)).replace(/\t/g, TAB).replace(/\r?\n/g, " ").replace(UNSAFE, "");
}

/**
 * A session or tab name as the dashboard shows and sorts it.
 *
 * @param {unknown} value
 * @returns {string} "" when there is nothing to show
 */
export function nameText(value) {
  return clean(value).trim();
}

/**
 * @param {string} cluster
 * @returns {number}
 */
function clusterWidth(cluster) {
  const code = cluster.codePointAt(0) ?? 0;
  if (cluster.includes("\u20E3")) return 2;
  if (code < 0x300) return 1;
  if (ZERO_WIDTH.test(cluster)) return 0;
  if (EMOJI_PRESENTATION.test(cluster)) return 2;
  if (cluster.includes("\uFE0F") && PICTOGRAPHIC.test(cluster)) return 2;
  return WIDE_RANGES.some(([low, high]) => code >= low && code <= high) ? 2 : 1;
}

/**
 * Split text into graphemes with their terminal widths. A grapheme is the unit
 * the renderer never splits.
 *
 * @param {string} text already passed through `clean`
 * @returns {Cluster[]}
 */
export function clusters(text) {
  if (PRINTABLE_ASCII.test(text)) return Array.from(text, (char) => ({ text: char, width: 1 }));
  return Array.from(segmenter.segment(text), ({ segment }) => ({ text: segment, width: clusterWidth(segment) }));
}

/**
 * @param {string} text already passed through `clean`
 * @returns {number} terminal columns
 */
export function textWidth(text) {
  if (PRINTABLE_ASCII.test(text)) return text.length;
  return clusters(text).reduce((sum, cluster) => sum + cluster.width, 0);
}

/**
 * @param {Span[]} spans
 * @returns {number}
 */
export function spansWidth(spans) {
  return spans.reduce((sum, [text]) => sum + textWidth(text), 0);
}

/**
 * The longest prefix that fits in `width` columns, never ending inside a glyph.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
function takeWidth(text, width) {
  let used = 0;
  let out = "";
  for (const cluster of clusters(text)) {
    if (used + cluster.width > width) break;
    used += cluster.width;
    out += cluster.text;
  }
  return out;
}

/**
 * The longest suffix that fits in `width` columns.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function takeWidthEnd(text, width) {
  let used = 0;
  const kept = [];
  for (const cluster of clusters(text).reverse()) {
    if (used + cluster.width > width) break;
    used += cluster.width;
    kept.push(cluster.text);
  }
  return kept.reverse().join("");
}

/**
 * Cut text to `width` columns, marking the cut with an ellipsis.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function truncate(text, width) {
  if (width <= 0) return "";
  if (textWidth(text) <= width) return text;
  return `${takeWidth(text, width - 1)}…`;
}

/**
 * Fit a message into `width` columns at a word boundary, so a status line
 * never ends mid-word.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function fitWords(text, width) {
  if (textWidth(text) <= width) return text;
  let fitted = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = fitted ? `${fitted} ${word}` : word;
    if (textWidth(next) + 1 > width) break;
    fitted = next;
  }
  return `${fitted}…`;
}

/**
 * @param {number} value
 * @returns {number}
 */
function byte(value) {
  return Math.min(255, Math.max(0, Number.isFinite(value) ? value : 0));
}

/**
 * Read an extended color (`38;5;n` or `38;2;r;g;b`) starting after the 38/48.
 *
 * @param {number[]} params
 * @param {number} at index of the mode parameter
 * @returns {{ color: Color | undefined, next: number }}
 */
function extendedColor(params, at) {
  if (params[at] === 5) return { color: byte(params[at + 1]), next: at + 2 };
  if (params[at] === 2) {
    // The colon form carries an empty colorspace slot: 38:2::r:g:b.
    const start = Number.isNaN(params[at + 1]) ? at + 2 : at + 1;
    return { color: [byte(params[start]), byte(params[start + 1]), byte(params[start + 2])], next: start + 3 };
  }
  return { color: undefined, next: at + 1 };
}

/**
 * @param {Style} style
 * @param {string} body the parameters of one SGR sequence
 * @param {Style} base what a reset returns to
 * @returns {Style}
 */
function applySgr(style, body, base) {
  const params = body === "" ? [0] : body.split(/[;:]/).map((part) => (part === "" ? Number.NaN : Number(part)));
  let next = { ...style };
  for (let i = 0; i < params.length; i += 1) {
    const code = Number.isNaN(params[i]) ? 0 : params[i];
    if (code === 0) next = { ...base };
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.reverse = true;
    else if (code === 22) next.bold = next.dim = false;
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.reverse = false;
    else if (code >= 30 && code <= 37) next.fg = code - 30;
    else if (code >= 90 && code <= 97) next.fg = code - 90 + 8;
    else if (code === 39) next.fg = base.fg;
    else if (code >= 40 && code <= 47) next.bg = code - 40;
    else if (code >= 100 && code <= 107) next.bg = code - 100 + 8;
    else if (code === 49) next.bg = base.bg;
    else if (code === 38 || code === 48) {
      const extended = extendedColor(params, i + 1);
      if (extended.color !== undefined) next[code === 38 ? "fg" : "bg"] = extended.color;
      i = extended.next - 1;
    }
  }
  return next;
}

/**
 * Turn captured terminal output into styled lines. Colors and text attributes
 * are kept as data; every other escape sequence is dropped, so nothing in the
 * capture can move the cursor or reach the terminal as a control.
 *
 * @param {string} text
 * @param {Style} [base]
 * @returns {Span[][]} one span list per line
 */
export function parseAnsi(text, base = PLAIN) {
  /** @type {Span[][]} */
  const lines = [[]];
  let style = base;
  /** @param {string} chunk */
  const push = (chunk) => {
    chunk.split("\n").forEach((part, index) => {
      if (index > 0) lines.push([]);
      const safe = part.replace(/\t/g, TAB).replace(UNSAFE, "");
      if (safe) lines[lines.length - 1].push([safe, style]);
    });
  };
  let last = 0;
  for (const match of String(text).matchAll(ESCAPE)) {
    push(text.slice(last, match.index));
    last = match.index + match[0].length;
    if (match[2] === "m" && !/[<=>?]/.test(match[1])) style = applySgr(style, match[1], base);
  }
  push(text.slice(last));
  return lines;
}

/**
 * Cut styled text to `width` columns, marking the cut with an ellipsis in the
 * style of the span it falls in.
 *
 * @param {Span[]} spans
 * @param {number} width
 * @returns {Span[]}
 */
export function truncateSpans(spans, width) {
  if (spansWidth(spans) <= width) return spans;
  /** @type {Span[]} */
  const kept = [];
  let room = Math.max(0, width - 1);
  for (const [text, style] of spans) {
    const part = takeWidth(text, room);
    room -= textWidth(part);
    if (part.length < text.length) {
      if (width > 0) kept.push([`${part}…`, style]);
      return kept;
    }
    kept.push([part, style]);
  }
  return kept;
}
