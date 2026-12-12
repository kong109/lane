import path from "node:path";

/**
 * Prompt capture for Muse Code (checked against Muse Code 1.4.28).
 *
 * Muse reads `<config>/muse/settings.json`, strict JSON with a required `schema_version`, where
 * `<config>` is `$XDG_CONFIG_HOME` or `~/.config`. A hook in its `hooks` member runs with a
 * scrubbed environment (HOME, PATH, PWD, TERM, MUSE_SESSION_ID, MUSE_THREAD_ID), so it cannot
 * tell which pane it runs in. Only hooks in the one file that `managed_hooks_path` names also
 * receive the variables listed in `managed_hooks_env_vars`. Lane therefore keeps a hooks file
 * of its own and points `managed_hooks_path` at it. When that setting already names another
 * file, Lane leaves it alone and adds its hook to `hooks` in settings.json, without pane
 * variables.
 *
 * `UserPromptSubmit` sends this JSON on stdin: `cwd`, `hook_event_name`, `model`,
 * `permission_mode`, `prompt`, `session_id`, `transcript_path` (null in 1.4.28), `turn_id`.
 */

/** The variables that tell the hook which multiplexer pane the prompt came from. */
export const MUSE_PANE_ENV_VARS = Object.freeze([
  "REX_BLOCK",
  "TMUX_PANE",
  "HERDR_PANE_ID",
  "TUIOS_PANE_ID",
]);

const EVENT = "UserPromptSubmit";
const HOOKS_FILE = "lane-prompt-hooks.json";
const NOTE = "Written by lane for prompt capture. Lane rewrites and removes this file.";

/**
 * @typedef {object} Change
 * @property {string} path Absolute path.
 * @property {string | null} content The whole file, or null to delete it.
 */

/**
 * What an earlier install recorded in the `lane` member of Lane's hooks file. Muse ignores that
 * member. `added` lists the names Lane itself put in `managed_hooks_env_vars`, so that removal
 * leaves a name the user listed.
 * @typedef {object} Install
 * @property {string | null} command
 * @property {readonly string[]} added
 */

/**
 * The files to write so that Muse runs `command` on every submitted prompt, or stops doing so.
 * Apply the changes in the order returned: a stop between two of them leaves a state that the
 * next call repairs.
 * @param {object} options
 * @param {string} options.home The user's home directory, absolute.
 * @param {Readonly<Record<string, string | undefined>>} [options.env]
 * @param {string} options.command A shell command that reads the payload on stdin and prints `{}`.
 * @param {boolean} options.enabled
 * @param {(path: string) => Promise<string | null>} options.read Resolves null for a missing file.
 * @returns {Promise<Change[]>} Only the files whose content must change.
 */
export async function museChanges({ home, env = {}, command, enabled, read }) {
  if (typeof command !== "string" || command.trim() === "") {
    throw museError("muse_command_invalid", "the Muse prompt hook command must be a non-empty string");
  }
  const paths = musePaths(home, env);
  const settingsText = await read(paths.settings);
  const hooksText = await read(paths.hooks);
  const prior = priorInstall(paths.hooks, hooksText);
  const before = settingsText === null ? { schema_version: 1 } : parseRecord(paths.settings, settingsText);
  const settings = structuredClone(before);

  const ownsPath = (value) => typeof value === "string" && path.normalize(value) === paths.hooks;
  const free = (value) => value === undefined || value === null || value === "" || ownsPath(value);
  const managed = enabled && free(env.TBH_MANAGED_HOOKS_PATH) && free(settings.managed_hooks_path);
  const inSettings = enabled && !managed;

  const stale = new Set(prior?.command ? [prior.command, command] : [command]);
  if (inSettings) stale.delete(command);
  removeHandlers(settings, stale);
  if (inSettings) addHandler(paths.settings, settings, command);

  if (managed) settings.managed_hooks_path = paths.hooks;
  else if (ownsPath(settings.managed_hooks_path)) delete settings.managed_hooks_path;
  const added = reconcileEnvVars(paths.settings, settings, prior?.added ?? [], managed ? MUSE_PANE_ENV_VARS : []);

  /** @type {Change[]} */
  const changes = [];
  if (JSON.stringify(settings) !== JSON.stringify(before)) {
    changes.push({ path: paths.settings, content: formatLike(settingsText, settings) });
  }
  const hooksContent = enabled ? hooksFile({ command, added }, managed) : null;
  if (hooksContent !== hooksText) {
    const change = { path: paths.hooks, content: hooksContent };
    if (enabled) changes.unshift(change);
    else changes.push(change);
  }
  return changes;
}

/**
 * @param {string} home
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {{ settings: string, hooks: string }}
 */
export function musePaths(home, env = {}) {
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  if (!path.isAbsolute(config)) {
    throw museError(
      "muse_config_dir_relative",
      `the Muse config directory ${config} is relative, so Muse resolves it against its own working directory; pass an absolute home or XDG_CONFIG_HOME`,
    );
  }
  const dir = path.join(config, "muse");
  return { settings: path.join(dir, "settings.json"), hooks: path.join(dir, HOOKS_FILE) };
}

/**
 * @param {string} file
 * @param {string | null} text
 * @returns {Install | null}
 */
function priorInstall(file, text) {
  if (text === null) return null;
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = null;
  }
  if (!isRecord(doc) || !isRecord(doc.lane)) {
    throw museError("muse_hooks_file_foreign", `${file} exists and lane did not write it; move it away, then retry`);
  }
  const { command, added_env_vars: added } = doc.lane;
  return {
    command: typeof command === "string" ? command : null,
    added: Array.isArray(added) ? added.filter((name) => typeof name === "string") : [],
  };
}

/**
 * @param {{ command: string, added: readonly string[] }} install
 * @param {boolean} managed Whether Muse loads this file. Otherwise it only records the install.
 */
function hooksFile({ command, added }, managed) {
  const lane = { note: NOTE, command, added_env_vars: added };
  const doc = managed ? { lane, hooks: { [EVENT]: [handlerGroup(command)] } } : { lane };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** @param {string} command */
function handlerGroup(command) {
  return { hooks: [{ type: "command", command }] };
}

/**
 * Removes the handlers that run one of `commands`, and a group or member that this empties.
 * @param {Record<string, any>} settings
 * @param {ReadonlySet<string>} commands
 */
function removeHandlers(settings, commands) {
  const { hooks } = settings;
  if (!isRecord(hooks) || !Array.isArray(hooks[EVENT])) return;
  let removed = false;
  const groups = hooks[EVENT].flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [group];
    const handlers = group.hooks.filter((handler) => !(isRecord(handler) && commands.has(handler.command)));
    if (handlers.length === group.hooks.length) return [group];
    removed = true;
    return handlers.length === 0 ? [] : [{ ...group, hooks: handlers }];
  });
  if (!removed) return;
  if (groups.length > 0) hooks[EVENT] = groups;
  else delete hooks[EVENT];
  if (Object.keys(hooks).length === 0) delete settings.hooks;
}

/**
 * @param {string} file
 * @param {Record<string, any>} settings
 * @param {string} command
 */
function addHandler(file, settings, command) {
  settings.hooks ??= {};
  if (!isRecord(settings.hooks)) throw museError("muse_settings_invalid", `${file}: \`hooks\` is not an object`);
  settings.hooks[EVENT] ??= [];
  const groups = settings.hooks[EVENT];
  if (!Array.isArray(groups)) throw museError("muse_settings_invalid", `${file}: \`hooks.${EVENT}\` is not an array`);
  const present = groups.some(
    (group) => isRecord(group) && Array.isArray(group.hooks) && group.hooks.some((handler) => isRecord(handler) && handler.command === command),
  );
  if (!present) groups.push(handlerGroup(command));
}

/**
 * Makes `managed_hooks_env_vars` hold every name in `wanted`, and drops the names an earlier
 * install added that are no longer wanted.
 * @param {string} file
 * @param {Record<string, any>} settings
 * @param {readonly string[]} priorAdded
 * @param {readonly string[]} wanted
 * @returns {string[]} The names in the list that Lane added.
 */
function reconcileEnvVars(file, settings, priorAdded, wanted) {
  const current = settings.managed_hooks_env_vars ?? [];
  if (!Array.isArray(current)) {
    if (wanted.length === 0) return [];
    throw museError("muse_settings_invalid", `${file}: \`managed_hooks_env_vars\` is not an array`);
  }
  const kept = current.filter((name) => !priorAdded.includes(name) || wanted.includes(name));
  const missing = wanted.filter((name) => !kept.includes(name));
  const next = [...kept, ...missing];
  if (kept.length !== current.length || missing.length > 0) {
    if (next.length > 0) settings.managed_hooks_env_vars = next;
    else delete settings.managed_hooks_env_vars;
  }
  return [...priorAdded.filter((name) => wanted.includes(name) && current.includes(name)), ...missing];
}

/**
 * @param {string} file
 * @param {string} text
 * @returns {Record<string, any>}
 */
function parseRecord(file, text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw museError("muse_settings_invalid", `${file} is not valid JSON (${/** @type {Error} */ (error).message}); lane left it unchanged`);
  }
  if (!isRecord(doc)) throw museError("muse_settings_invalid", `${file} does not hold a JSON object; lane left it unchanged`);
  return doc;
}

/**
 * Serializes with the indentation and final newline of `original`.
 * @param {string | null} original
 * @param {Record<string, any>} doc
 */
function formatLike(original, doc) {
  const indent = original?.match(/^([ \t]+)"/m)?.[1] ?? "  ";
  const newline = original === null || original.endsWith("\n") ? "\n" : "";
  return JSON.stringify(doc, null, indent) + newline;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} code
 * @param {string} message
 */
function museError(code, message) {
  return Object.assign(new Error(message), { code });
}
