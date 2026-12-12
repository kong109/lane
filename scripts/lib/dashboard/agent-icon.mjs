import { fg } from "./render-format.mjs";
import { PLAIN } from "./render-text.mjs";

/**
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").State} State
 * @typedef {import("./render-text.mjs").Color} Color
 */

/**
 * The glyph and brand color of each agent kind, matching the identity defaults of workrex.
 * A kind without a color takes the terminal's own foreground.
 *
 * @type {ReadonlyMap<string, { glyph: string, color?: Color }>}
 */
const IDENTITIES = new Map(Object.entries({
  claude: { glyph: "CC", color: [0xd9, 0x77, 0x57] },
  codex: { glyph: "CX", color: [0x10, 0xa3, 0x7f] },
  opencode: { glyph: "OC", color: 4 },
  gemini: { glyph: "G", color: [0x07, 0x8e, 0xfa] },
  agy: { glyph: "⋂", color: [0x89, 0x57, 0xe5] },
  pi: { glyph: "π", color: [0x96, 0xbb, 0xb5] },
  omp: { glyph: "⌥", color: [0xe0, 0x57, 0x35] },
  "kiro-cli": { glyph: "K" },
  vibe: { glyph: "V", color: [0xff, 0x82, 0x05] },
  copilot: { glyph: "CP", color: [0x89, 0x57, 0xe5] },
  grok: { glyph: "GK", color: [0x1d, 0x9b, 0xf0] },
  muse: { glyph: "MU", color: [0x00, 0x82, 0xfb] },
}));

/**
 * The grayscale theme and `NO_COLOR` both ask for no brand color.
 *
 * @param {State} state
 */
function monochrome(state) {
  const theme = String(state.theme ?? state.config?.theme ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return /^graphitecode(light|dark)?$/.test(theme) || Boolean(process.env.NO_COLOR);
}

/**
 * @param {string | null | undefined} kind
 * @param {Frame} frame
 * @returns {import("./render-text.mjs").Span[]} `?` for a kind with no identity
 */
export function agentIconSpans(kind, { state, palette }) {
  const identity = IDENTITIES.get(kind ?? "");
  const glyph = identity?.glyph ?? "?";
  if (monochrome(state)) return [[glyph, PLAIN]];
  const color = identity ? identity.color : palette.dimmed;
  return [[glyph, color === undefined ? PLAIN : fg(color)]];
}
