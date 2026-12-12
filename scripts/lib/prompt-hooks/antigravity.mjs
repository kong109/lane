/**
 * Antigravity CLI (`agy`) prompt capture: where its user-wide hooks file is, and how Lane's hook
 * goes into and comes out of that file's parsed JSON.
 *
 * The file maps a hook name to a definition: `{ enabled?: boolean, <Event>?: handler[] }`. Lane
 * owns the definition named `AGY_HOOK_NAME` and one `PreInvocation` handler in it. agy runs the
 * handler before every model call with the event as JSON on stdin; the prompt is `lastUserInput`
 * and the turn's first call has `invocationNum` 0.
 */
import { posix, win32 } from "node:path";

export const AGY_HOOK_NAME = "lane-prompt-capture";
export const AGY_EVENT = "PreInvocation";

const EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"];
// agy waits for the handler before it calls the model, 30 seconds unless told less.
const TIMEOUT_SECONDS = 10;

/**
 * The hooks file agy reads for every project of one user.
 * @param {{ home?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function agyPath({ home, env = {} } = {}) {
  const root = home || env.HOME || env.USERPROFILE;
  const path = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root ?? "") ? win32 : posix;
  if (!root || !path.isAbsolute(root)) throw new Error(`agy hooks: home directory must be an absolute path, got ${JSON.stringify(root ?? null)}`);
  return path.join(root, ".gemini", "config", "hooks.json");
}

/**
 * The parsed hooks file with Lane's handler added or removed. Every other hook and handler comes
 * back unchanged, and `config` itself is never modified.
 * @param {unknown} config the parsed file, `{}` when it does not exist
 * @param {string} command the shell command line agy runs, already quoted
 * @param {boolean} enabled
 * @returns {Record<string, unknown>}
 */
export function updateAgy(config, command, enabled) {
  if (typeof command !== "string" || !command.trim()) throw new Error("agy hooks: command must be a non-empty string");
  const definitions = checked(config);
  const definition = /** @type {Record<string, unknown> | null | undefined} */ (definitions[AGY_HOOK_NAME]);
  const handlers = /** @type {unknown[]} */ (definition?.[AGY_EVENT] ?? []);
  const next = { ...definitions };

  if (enabled) {
    const rest = { ...definition };
    // A definition switched off in agy's /hooks screen would leave capture silently dead.
    if (rest.enabled === false) delete rest.enabled;
    rest[AGY_EVENT] = handlers.some((handler) => isLaneHandler(handler, command))
      ? handlers
      : [...handlers, { type: "command", command, timeout: TIMEOUT_SECONDS }];
    next[AGY_HOOK_NAME] = rest;
    return next;
  }

  if (!definition) return next;
  const kept = handlers.filter((handler) => !isLaneHandler(handler, command));
  if (kept.length === handlers.length) return next;
  const rest = { ...definition, [AGY_EVENT]: kept };
  if (!kept.length) delete rest[AGY_EVENT];
  if (Object.keys(rest).every((key) => key === "enabled")) delete next[AGY_HOOK_NAME];
  else next[AGY_HOOK_NAME] = rest;
  return next;
}

/** @param {unknown} handler @param {string} command */
function isLaneHandler(handler, command) {
  return isObject(handler) && handler.command === command && (handler.type ?? "command") === "command";
}

/**
 * agy drops the whole file, Lane's hook included, when one definition has the wrong shape, so a
 * file like that is refused instead of edited.
 * @param {unknown} config
 * @returns {Record<string, unknown>}
 */
function checked(config) {
  if (!isObject(config)) throw new Error("agy hooks: hooks.json must hold a JSON object of named hooks");
  for (const [name, definition] of Object.entries(config)) {
    if (definition === null) continue;
    if (!isObject(definition)) throw new Error(`agy hooks: hook ${JSON.stringify(name)} must be an object`);
    if (definition.enabled != null && typeof definition.enabled !== "boolean") {
      throw new Error(`agy hooks: hook ${JSON.stringify(name)} has an "enabled" that is not true or false`);
    }
    for (const event of EVENTS) {
      const handlers = definition[event];
      if (handlers == null) continue;
      if (!Array.isArray(handlers) || handlers.some((handler) => handler !== null && !isObject(handler))) {
        throw new Error(`agy hooks: hook ${JSON.stringify(name)} must list ${event} handlers as an array of objects`);
      }
    }
  }
  return config;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
