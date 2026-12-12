import { AGENT_COLORS } from "./agent-colors.mjs";
import { fg } from "./render-format.mjs";
import { PLAIN } from "./render-text.mjs";

/**
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").State} State
 */

/** @type {ReadonlyMap<string, [string, string]>} Symbol and short label for each CLI. */
const IDENTITIES = new Map(Object.entries({
  claude: ["✳", "CC"],
  codex: ["⬡", "CX"],
  opencode: ["▣", "OC"],
  gemini: ["✦", "G"],
  agy: ["⋂", "AG"],
  pi: ["π", "π"],
  omp: ["⌥", "⌥"],
  "kiro-cli": ["◓", "K"],
  vibe: ["▚", "V"],
  copilot: ["⚇", "CP"],
  grok: ["⊘", "GK"],
  muse: ["∞", "MU"],
}));

/**
 * The grayscale theme and `NO_COLOR` both ask for no brand color.
 *
 * @param {State} state
 */
export function monochrome(state) {
  const theme = String(state.theme ?? state.config?.theme ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return /^graphitecode(light|dark)?$/.test(theme) || Boolean(process.env.NO_COLOR);
}

/**
 * @param {string | null | undefined} kind
 * @param {Frame} frame
 * @returns {import("./render-text.mjs").Span[]} a dimmed generic symbol for a kind lane does not know
 */
export function agentIconSpans(kind, { state, palette }) {
  const key = kind ?? "";
  const identity = IDENTITIES.get(key);
  const glyph = identity?.[state.agentShortcodes ? 1 : 0] ?? "◇";
  if (monochrome(state)) return [[glyph, PLAIN]];
  return [[glyph, fg(identity ? AGENT_COLORS[key] : palette.dimmed)]];
}
