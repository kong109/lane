import { AGENT_COLORS } from "./agent-colors.mjs";
import { fg } from "./render-format.mjs";
import { PLAIN } from "./render-text.mjs";

/**
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").State} State
 */

/**
 * The symbol each agent kind shows where its logo cannot be drawn. Each is one
 * column wide and echoes the brand's mark without spelling its name.
 *
 * @type {ReadonlyMap<string, string>}
 */
const SYMBOLS = new Map(Object.entries({
  claude: "✳",
  codex: "⬡",
  opencode: "▣",
  gemini: "✦",
  agy: "⋂",
  pi: "π",
  omp: "⌥",
  "kiro-cli": "◓",
  vibe: "▚",
  copilot: "⚇",
  grok: "⊘",
  muse: "∞",
}));

/** For a custom or missing kind. */
const GENERIC_SYMBOL = "◇";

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
 * @returns {import("./render-text.mjs").Span[]} a dimmed generic symbol for a kind lane does not know
 */
export function agentIconSpans(kind, { state, palette }) {
  const symbol = SYMBOLS.get(kind ?? "");
  const glyph = symbol ?? GENERIC_SYMBOL;
  if (monochrome(state)) return [[glyph, PLAIN]];
  // Only a known kind reads AGENT_COLORS, so `constructor` never reaches a prototype.
  const color = symbol === undefined ? palette.dimmed : AGENT_COLORS[/** @type {string} */ (kind)];
  return [[glyph, color === undefined ? PLAIN : fg(color)]];
}
