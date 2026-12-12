/**
 * Prompt capture for the harnesses that load a user plugin from a directory: Pi, OMP and OpenCode.
 *
 * `extension` returns the file to write. Each harness finds it in its own user plugin directory
 * with no settings change. The plugin starts `node <recorder> <kind>` for each prompt the user
 * submits and writes `{"prompt","session_id"}` to its stdin.
 */
import path from "node:path";

export const MARKER = "// lane-prompt-hook v1";

/**
 * @typedef {object} ExtensionInput
 * @property {string} home Absolute home directory of the user the harness runs as.
 * @property {Record<string, string | undefined>} env Environment the harness starts with.
 * @property {string} node Absolute filename of the Node binary that runs the recorder.
 * @property {string} recorder Absolute filename of the recorder script.
 */

/**
 * @param {"pi" | "omp" | "opencode"} kind
 * @param {ExtensionInput} input
 * @returns {{path: string, content: string}}
 */
export function extension(kind, { home, env, node, recorder }) {
  const dir = DIRECTORIES[kind];
  if (!dir) throw new Error(`No prompt extension for ${kind}`);
  const body = kind === "opencode" ? OPENCODE : agentExtension(kind);
  return {
    path: path.join(dir(home, env), `lane-prompt-hook-${kind}.js`),
    content: [MARKER, recorderSource(kind, node, recorder), body].join("\n"),
  };
}

/** The directory each harness scans for user plugins. */
const DIRECTORIES = {
  /** `PI_CODING_AGENT_DIR` moves `~/.pi/agent`, and Pi expands a leading `~` in it. */
  pi: (home, env) => path.join(absolute(tilde(env.PI_CODING_AGENT_DIR, home)) ?? path.join(home, ".pi", "agent"), "extensions"),
  /** A named profile has its own agent directory, and then OMP ignores `PI_CODING_AGENT_DIR`. */
  omp(home, env) {
    const root = path.join(home, env.PI_CONFIG_DIR || ".omp");
    const profile = ompProfile(env);
    if (profile) return path.join(root, "profiles", profile, "agent", "extensions");
    return path.join(absolute(env.PI_CODING_AGENT_DIR) ?? path.join(root, "agent"), "extensions");
  },
  /** OpenCode 2 reads `OPENCODE_CONFIG_DIR` in place of its config directory; OpenCode 1 scans both. */
  opencode(home, env) {
    const config = absolute(env.OPENCODE_CONFIG_DIR) ?? path.join(absolute(env.XDG_CONFIG_HOME) ?? path.join(home, ".config"), "opencode");
    return path.join(config, "plugins");
  },
};

/** A directory override, or undefined when it is unset or depends on where the harness starts. */
function absolute(value) {
  return value && path.isAbsolute(value) ? path.normalize(value) : undefined;
}

function tilde(value, home) {
  if (value === "~") return home;
  return value && /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value;
}

/** OMP reads `PI_PROFILE` only when `OMP_PROFILE` is unset, and "default" names no profile. */
function ompProfile(env) {
  const name = (env.OMP_PROFILE ?? env.PI_PROFILE ?? "").trim();
  return name !== "default" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) && !name.endsWith(".") ? name : undefined;
}

/**
 * Source of `record`, which every plugin shares. It starts the recorder without a shell and does
 * not wait for it. A recorder that fails or hangs costs the agent nothing and prints nothing.
 */
function recorderSource(kind, node, recorder) {
  return `import { spawn } from "node:child_process";

const COMMAND = ${JSON.stringify(node)};
const ARGS = ${JSON.stringify([recorder, kind])};

function record(prompt, sessionId) {
  try {
    if (typeof prompt !== "string" || prompt.trim() === "") return;
    const child = spawn(COMMAND, ARGS, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const timer = setTimeout(() => child.kill(), 10000);
    timer.unref();
    const done = () => clearTimeout(timer);
    child.on("error", done);
    child.on("exit", done);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ prompt, session_id: typeof sessionId === "string" ? sessionId : "" }));
    child.unref();
  } catch {}
}
`;
}

/**
 * Pi and OMP share the extension API. `input` fires when the user submits text, before the agent
 * sees it. Text another extension injects arrives with the source "extension" and is skipped.
 *
 * Both harnesses read `PI_CODING_AGENT_DIR`, so one directory can hold both files. Each harness
 * sets its process title to its own name, and a plugin stays quiet in the other one's process.
 */
function agentExtension(kind) {
  const other = kind === "pi" ? ["omp"] : ["pi", "pi-rpc"];
  return `const OTHER_HARNESS = ${JSON.stringify(other)};

export default function lanePromptHook(pi) {
  if (OTHER_HARNESS.includes(process.title)) return;
  pi.on("input", (event, ctx) => {
    try {
      if (!event || event.source === "extension") return;
      let sessionId;
      try {
        sessionId = ctx.sessionManager.getSessionId();
      } catch {}
      record(event.text, sessionId);
    } catch {}
  });
}
`;
}

/**
 * One default export serves both OpenCode plugin APIs: OpenCode 2 calls `setup` and registers the
 * `prompt` hook, OpenCode 1 calls `server` and reads `chat.message`. A session with a parent is a
 * subagent, whose prompts the agent wrote, so the plugin looks the session up before it records.
 * The lookup runs after the hook returns, so it never delays the prompt.
 */
const OPENCODE = `function recordUserPrompt(prompt, sessionId, parentOf) {
  void (async () => {
    let parent;
    try {
      parent = await parentOf(sessionId);
    } catch {}
    if (!parent) record(prompt, sessionId);
  })();
}

function userText(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part) => part && part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string")
    .map((part) => part.text)
    .join("\\n");
}

export default {
  id: "lane.prompt-hook",
  async setup(ctx) {
    try {
      await ctx.session.hook("prompt", (event) => {
        try {
          recordUserPrompt(event.prompt.text, event.sessionID, async (sessionID) => (await ctx.session.get({ sessionID })).parentID);
        } catch {}
      });
    } catch {}
  },
  async server({ client }) {
    return {
      "chat.message": async (input, output) => {
        try {
          recordUserPrompt(userText(output.parts), input.sessionID, async (id) => (await client.session.get({ path: { id } })).data.parentID);
        } catch {}
      },
    };
  },
};
`;
