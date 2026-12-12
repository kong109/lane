import path from "node:path";

/**
 * Prompt-submission hooks for the agent CLIs that keep them in JSON. Each CLI
 * runs the Lane command when the user submits a prompt and writes the event as
 * JSON on the command's stdin. This module only computes: the caller reads and
 * writes the files.
 *
 * Vibe keeps its hooks in `~/.vibe/hooks.toml` (event `pre_agent`), which is
 * not JSON, so it has no entry here.
 *
 * @typedef {"claude" | "codex" | "gemini" | "copilot" | "grok" | "kiro-cli"} SubmitKind
 * @typedef {Record<string, unknown>} Json
 */

/** The file name Lane uses in a directory of hook files, where it owns the whole file. */
const LANE_FILE = "lane-prompt-submit.json";

/** Kiro requires a name on every hook. */
const KIRO_HOOK_NAME = "lane-prompt-submit";

/** Kiro CLI V3 writes the trigger in PascalCase and still reads the 2.x spelling. */
const KIRO_TRIGGERS = new Set(["UserPromptSubmit", "userPromptSubmit"]);

/**
 * Where each CLI reads its user-level hooks: the variable that moves its
 * directory, the directory below the home directory, and the file below that.
 * `envIsHome` marks a variable that replaces the home directory itself.
 *
 * @type {Readonly<Record<SubmitKind, Readonly<{
 *   dirEnv: string | null,
 *   envIsHome?: boolean,
 *   homeDir: string,
 *   file: readonly string[],
 * }>>>}
 */
const LOCATIONS = Object.freeze({
  claude: Object.freeze({ dirEnv: "CLAUDE_CONFIG_DIR", homeDir: ".claude", file: Object.freeze(["settings.json"]) }),
  codex: Object.freeze({ dirEnv: "CODEX_HOME", homeDir: ".codex", file: Object.freeze(["hooks.json"]) }),
  gemini: Object.freeze({
    dirEnv: "GEMINI_CLI_HOME",
    envIsHome: true,
    homeDir: ".gemini",
    file: Object.freeze(["settings.json"]),
  }),
  copilot: Object.freeze({ dirEnv: "COPILOT_HOME", homeDir: ".copilot", file: Object.freeze(["hooks", LANE_FILE]) }),
  grok: Object.freeze({ dirEnv: "GROK_HOME", homeDir: ".grok", file: Object.freeze(["hooks", LANE_FILE]) }),
  "kiro-cli": Object.freeze({ dirEnv: null, homeDir: ".kiro", file: Object.freeze(["hooks", LANE_FILE]) }),
});

/**
 * The event name under `hooks` for the CLIs that group handlers by matcher,
 * the shape Claude Code's settings file holds.
 *
 * @type {Readonly<Partial<Record<SubmitKind, string>>>}
 */
const GROUPED_EVENT = Object.freeze({
  claude: "UserPromptSubmit",
  codex: "UserPromptSubmit",
  grok: "UserPromptSubmit",
  gemini: "BeforeAgent",
});

/** Copilot's camelCase event, which sends camelCase fields. */
const COPILOT_EVENT = "userPromptSubmitted";

/**
 * @param {unknown} value
 * @returns {value is Json}
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} kind
 * @returns {kind is SubmitKind}
 */
function isSubmitKind(kind) {
  return Object.hasOwn(LOCATIONS, kind);
}

/**
 * @param {string} kind
 * @param {string} where
 * @param {string} expected
 * @returns {Error}
 */
function malformed(kind, where, expected) {
  return new Error(`${kind} prompt hook config is malformed: ${where} must be ${expected}`);
}

/**
 * @param {string} kind
 * @param {unknown} value
 * @param {string} where
 * @returns {Json}
 */
function object(kind, value, where) {
  if (!isObject(value)) throw malformed(kind, where, "an object");
  return value;
}

/**
 * @param {string} kind
 * @param {unknown} value
 * @param {string} where
 * @returns {unknown[]}
 */
function array(kind, value, where) {
  if (!Array.isArray(value)) throw malformed(kind, where, "an array");
  return value;
}

/**
 * The file `kind` reads its user-level prompt-submission hook from.
 *
 * @param {string} kind
 * @param {{ home: string, env?: Readonly<Record<string, string | undefined>> }} host the home directory and environment of the machine the CLI runs on
 * @returns {string | null} null when Lane cannot install a prompt hook for `kind`
 */
export function submitPath(kind, { home, env = {} }) {
  if (!isSubmitKind(kind)) return null;
  if (typeof home !== "string" || !path.isAbsolute(home)) {
    throw new Error(`home directory must be an absolute path, got ${JSON.stringify(home)}`);
  }
  const { dirEnv, envIsHome = false, homeDir, file } = LOCATIONS[kind];
  const override = dirEnv === null ? undefined : env[dirEnv];
  if (override === undefined || override === "") return path.join(home, homeDir, ...file);
  if (!path.isAbsolute(override)) {
    throw new Error(`${dirEnv} must be an absolute path to locate the ${kind} prompt hook, got ${JSON.stringify(override)}`);
  }
  return envIsHome ? path.join(override, homeDir, ...file) : path.join(override, ...file);
}

/**
 * Adds or removes Lane's prompt-submission hook in the parsed content of the
 * file `submitPath` names. The input is never changed. Only a hook that runs
 * exactly `command` on the prompt-submission event is Lane's: adding is a
 * no-op when one is present, and removing takes every one and nothing else.
 *
 * @param {string} kind
 * @param {unknown} config the parsed file, or `{}` for a missing one
 * @param {string} command the shell command to run, already quoted for the host's shell
 * @param {boolean} enabled
 * @returns {Json}
 */
export function updateSubmit(kind, config, command, enabled) {
  if (!isSubmitKind(kind)) throw new Error(`${kind} has no JSON prompt hook`);
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("prompt hook command must be a non-empty string");
  }
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  const root = object(kind, config, "the top level");
  if (kind === "copilot") return updateCopilot(root, command, enabled);
  if (kind === "kiro-cli") return updateKiro(root, command, enabled);
  return updateGrouped(kind, root, /** @type {string} */ (GROUPED_EVENT[kind]), command, enabled);
}

/**
 * `{ hooks: { <event>: [{ matcher?, hooks: [{ type: "command", command }] }] } }`
 *
 * @param {SubmitKind} kind
 * @param {Json} root
 * @param {string} event
 * @param {string} command
 * @param {boolean} enabled
 * @returns {Json}
 */
function updateGrouped(kind, root, event, command, enabled) {
  const hooks = root.hooks === undefined ? {} : object(kind, root.hooks, "hooks");
  const where = `hooks.${event}`;
  const groups = hooks[event] === undefined ? [] : array(kind, hooks[event], where);
  const handlers = groups.map((group, index) =>
    array(kind, object(kind, group, `${where}[${index}]`).hooks, `${where}[${index}].hooks`).map((handler, at) =>
      object(kind, handler, `${where}[${index}].hooks[${at}]`),
    ),
  );
  /** @param {Json} handler */
  const isLane = handler => handler.type === "command" && handler.command === command;

  if (enabled) {
    if (handlers.some(list => list.some(isLane))) return { ...root };
    const added = [...groups, { hooks: [{ type: "command", command }] }];
    return { ...root, hooks: { ...hooks, [event]: added } };
  }

  if (!handlers.some(list => list.some(isLane))) return { ...root };
  /** @type {unknown[]} */
  const kept = [];
  groups.forEach((group, index) => {
    const others = handlers[index].filter(handler => !isLane(handler));
    if (others.length === handlers[index].length) kept.push(group);
    else if (others.length > 0) kept.push({ .../** @type {Json} */ (group), hooks: others });
  });
  if (kept.length > 0) return { ...root, hooks: { ...hooks, [event]: kept } };
  const { [event]: _event, ...otherEvents } = hooks;
  if (Object.keys(otherEvents).length > 0) return { ...root, hooks: otherEvents };
  const { hooks: _hooks, ...rest } = root;
  return rest;
}

/**
 * `{ version: 1, hooks: { userPromptSubmitted: [{ type: "command", bash, powershell }] } }`
 *
 * Copilot picks `bash` or `powershell` by platform. Both hold the command, as
 * the caller quotes it for the shell of the host the file lives on.
 *
 * @param {Json} root
 * @param {string} command
 * @param {boolean} enabled
 * @returns {Json}
 */
function updateCopilot(root, command, enabled) {
  const kind = "copilot";
  if (root.version !== undefined && root.version !== 1) throw malformed(kind, "version", "1");
  const hooks = root.hooks === undefined ? {} : object(kind, root.hooks, "hooks");
  const where = `hooks.${COPILOT_EVENT}`;
  const entries = (hooks[COPILOT_EVENT] === undefined ? [] : array(kind, hooks[COPILOT_EVENT], where)).map(
    (entry, index) => object(kind, entry, `${where}[${index}]`),
  );
  /** @param {Json} entry */
  const isLane = entry =>
    (entry.type === undefined || entry.type === "command") &&
    entry.exec === undefined &&
    (entry.bash === command || entry.powershell === command || entry.command === command);

  if (enabled) {
    if (entries.some(isLane)) return { ...root };
    const added = [...entries, { type: "command", bash: command, powershell: command }];
    return { ...root, version: 1, hooks: { ...hooks, [COPILOT_EVENT]: added } };
  }

  const kept = entries.filter(entry => !isLane(entry));
  if (kept.length === entries.length) return { ...root };
  const { [COPILOT_EVENT]: _removed, ...otherEvents } = hooks;
  return { ...root, hooks: kept.length > 0 ? { ...hooks, [COPILOT_EVENT]: kept } : otherEvents };
}

/**
 * `{ version: "v1", hooks: [{ name, trigger: "UserPromptSubmit", action: { type: "command", command } }] }`
 *
 * @param {Json} root
 * @param {string} command
 * @param {boolean} enabled
 * @returns {Json}
 */
function updateKiro(root, command, enabled) {
  const kind = "kiro-cli";
  if (root.version !== undefined && root.version !== "v1") throw malformed(kind, "version", '"v1"');
  const entries = (root.hooks === undefined ? [] : array(kind, root.hooks, "hooks")).map((entry, index) =>
    object(kind, entry, `hooks[${index}]`),
  );
  /** @param {Json} entry */
  const isLane = entry =>
    typeof entry.trigger === "string" &&
    KIRO_TRIGGERS.has(entry.trigger) &&
    isObject(entry.action) &&
    entry.action.type === "command" &&
    entry.action.command === command;

  if (enabled) {
    if (entries.some(isLane)) return { ...root };
    const hook = { name: KIRO_HOOK_NAME, trigger: "UserPromptSubmit", action: { type: "command", command } };
    return { ...root, version: "v1", hooks: [...entries, hook] };
  }

  const kept = entries.filter(entry => !isLane(entry));
  return kept.length === entries.length ? { ...root } : { ...root, hooks: kept };
}
