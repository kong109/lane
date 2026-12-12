import { parseAnsi } from "./render-text.mjs";

/**
 * State and keys of an agent's prompt history list, and of the preview pinned
 * at a prompt picked from it. `render-prompts.mjs` draws both.
 *
 * The list owns every event while it is open, so nothing typed in it can reach
 * an agent.
 *
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {Record<string, any>} Row
 * @typedef {import("./prompt-history.mjs").PromptEntry} PromptEntry
 * @typedef {{ preview: string, entries: PromptEntry[] }} PromptHistory entries are newest first
 *
 * @typedef {object} PromptOverlay `state.prompts`
 * @property {Row} row the agent the list was opened for, whatever the table does afterwards
 * @property {PromptHistory | null} history null until it has loaded
 * @property {string} error why loading, pinning or jumping failed
 * @property {number} index selected entry
 * @property {number} scroll first wrapped line of the selected prompt on screen
 *
 * @typedef {object} PromptPin `state.pin`, kept apart from `state.preview` so live output cannot replace it
 * @property {string} id row the lines belong to
 * @property {import("./render-text.mjs").Span[][]} lines
 * @property {number} start first line shown when the prompt was picked
 * @property {number} top first line shown now
 */

/** Lines of output kept above a pinned prompt. */
const CONTEXT_ABOVE = 1;
const WHEEL_LINES = 3;

/**
 * Reading a history and jumping to a prompt in the agent's own terminal, imported on first use.
 */
export const PROMPT_SERVICES = {
  /** @param {Context} context @param {Row} row @returns {Promise<PromptHistory>} */
  async loadPromptHistory(context, row) {
    const { loadPromptHistory } = await import("./prompt-history.mjs");
    return loadPromptHistory(context, row);
  },
  /** @param {Context} context @param {Row} row @param {PromptHistory} history @param {PromptEntry} entry @returns {Promise<void>} */
  async jumpToPrompt(context, row, history, entry) {
    const { jumpToPrompt } = await import("./prompt-jump.mjs");
    return jumpToPrompt(context, row, history, entry);
  },
};

/**
 * @param {any} state
 * @param {Row} row
 * @returns {PromptOverlay} the new list, still to be filled with its history
 */
export function openPrompts(state, row) {
  return (state.prompts = { row, history: null, error: "", index: 0, scroll: 0 });
}

/** @param {PromptOverlay} overlay @returns {PromptEntry | undefined} */
export function selectedPrompt(overlay) {
  return overlay.history?.entries[overlay.index];
}

/**
 * Apply one event to the open list.
 *
 * @param {any} state
 * @param {any} event a decoded input event
 * @param {Array<{ x: number, y: number, w: number, h: number, action: string, value?: any }>} hits from the last frame
 * @returns {"jump" | null} `jump` asks the caller to jump to the selected prompt; the rest is done here
 */
export function promptEvent(state, event, hits) {
  const overlay = /** @type {PromptOverlay} */ (state.prompts);
  const view = hits.find((hit) => hit.action === "promptText")?.value ?? { page: 1, max: 0 };

  /** @param {number} delta */
  const scrollBy = (delta) => {
    overlay.scroll = Math.max(0, Math.min(Math.min(overlay.scroll, view.max) + delta, view.max));
  };
  /** @param {number} index */
  const select = (index) => {
    const next = Math.max(0, Math.min(index, (overlay.history?.entries.length ?? 0) - 1));
    if (next === overlay.index) return;
    overlay.index = next;
    overlay.scroll = 0;
    overlay.error = "";
  };

  let key = event.type === "key" ? event.key : null;
  if (event.type === "mouse") {
    const hit = hits.findLast(({ x, y, w, h }) => event.x >= x && event.x < x + w && event.y >= y && event.y < y + h);
    if (event.button === "up" || event.button === "down") {
      const step = event.button === "up" ? -1 : 1;
      if (hit?.action === "promptText") scrollBy(step * WHEEL_LINES);
      else select(overlay.index + step);
    } else if (event.button === "left") {
      if (hit?.action === "promptItem") select(hit.value);
      if (hit?.action === "promptKey") key = hit.value;
    }
  }

  switch (key) {
    case "Esc":
    case "q":
      state.prompts = null;
      break;
    case "j":
    case "Down":
      select(overlay.index + 1);
      break;
    case "k":
    case "Up":
      select(overlay.index - 1);
      break;
    case "Home":
      select(0);
      break;
    case "End":
      select(Infinity);
      break;
    case "Ctrl+d":
      scrollBy(Math.ceil(view.page / 2));
      break;
    case "Ctrl+u":
      scrollBy(-Math.ceil(view.page / 2));
      break;
    case "PageDown":
      scrollBy(view.page);
      break;
    case "PageUp":
      scrollBy(-view.page);
      break;
    case "Enter":
      pinSelected(state);
      break;
    // Alt+Enter is `ESC CR`, which some terminals are set up to send for Shift+Enter.
    case "Shift+Enter":
    case "Alt+Enter":
    case "J":
      if (selectedPrompt(overlay)?.line != null) return "jump";
      break;
  }
  return null;
}

/**
 * Close the list and show its history in the preview, at the selected prompt.
 * @param {any} state
 */
function pinSelected(state) {
  const overlay = /** @type {PromptOverlay} */ (state.prompts);
  const entry = selectedPrompt(overlay);
  if (!entry || entry.line === null) return;
  if (state.rows[state.index]?.id !== overlay.row.id) {
    overlay.error = "This agent is not in the list right now; try again when it returns";
    return;
  }
  const lines = parseAnsi(/** @type {PromptHistory} */ (overlay.history).preview.trimEnd());
  const start = Math.max(0, Math.min(entry.line - CONTEXT_ABOVE, lines.length - 1));
  state.pin = { id: overlay.row.id, lines, start, top: start };
  state.previewScroll = 0;
  state.prompts = null;
}

/**
 * @param {any} state
 * @returns {PromptPin | null} the pin, when the selected row is the one it belongs to
 */
export function shownPin(state) {
  return state.pin && state.rows[state.index]?.id === state.pin.id ? state.pin : null;
}

/**
 * @param {PromptPin} pin
 * @param {number} delta lines toward history when positive
 * @param {number} visible lines the preview shows
 */
export function scrollPin(pin, delta, visible) {
  const last = Math.max(pin.start, pin.lines.length - visible);
  pin.top = Math.max(0, Math.min(pin.top - delta, last));
}

/**
 * Return the preview to live output.
 * @param {any} state
 * @returns {boolean} false when no pin was on screen
 */
export function unpin(state) {
  if (!shownPin(state)) return false;
  state.pin = null;
  return true;
}

/**
 * Drop the pin once the user has moved to another target or is typing to the agent. An agent that
 * merely drops out of a scan keeps its claim on the selection, so its pin is back when it is.
 *
 * @param {any} state
 */
export function reconcilePin(state) {
  if (!state.pin) return;
  if (state.tab !== "agents" || state.mode === "input" || state.selected.agents !== state.pin.id) state.pin = null;
}
