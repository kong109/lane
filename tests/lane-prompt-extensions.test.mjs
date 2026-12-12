import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { extension } from "../scripts/lib/prompt-hooks/extensions.mjs";

const NODE = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
const PROMPT = 'fix  the "parser"\n  keep $HOME and `ticks` — ünïcode';

/** Appends what it was started with, so a test can read back exactly what the plugin sent. */
const RECORDER = `const { appendFileSync } = require("node:fs");
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
  appendFileSync(process.env.LANE_TEST_OUT, JSON.stringify({ argv: process.argv.slice(2), stdin, tag: process.env.LANE_TEST_TAG }) + "\\n");
});`;

let root;
let home;
let recorder;
let out;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lane prompt ext test-"));
  home = join(root, "home dir");
  recorder = join(root, "lane share", "prompt recorder.cjs");
  out = join(root, "recorded.jsonl");
  mkdirSync(dirname(recorder), { recursive: true });
  writeFileSync(recorder, RECORDER);
  process.env.LANE_TEST_OUT = out;
  process.env.LANE_TEST_TAG = "inherited";
});

afterEach(() => {
  delete process.env.LANE_TEST_OUT;
  delete process.env.LANE_TEST_TAG;
  rmSync(root, { recursive: true, force: true });
});

/** Writes the plugin where `extension` says and loads it as its harness would. */
async function load(kind, input = {}) {
  const plugin = extension(kind, { home, env: {}, node: NODE, recorder, ...input });
  mkdirSync(dirname(plugin.path), { recursive: true });
  writeFileSync(plugin.path, plugin.content);
  return (await import(pathToFileURL(plugin.path).href)).default;
}

/** Waits for `count` recorder runs and returns what each one received. */
async function recorded(count) {
  for (let waited = 0; waited < 10_000; waited += 25) {
    const lines = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean) : [];
    if (lines.length >= count) {
      return lines.map((line) => {
        const run = JSON.parse(line);
        return { ...run, stdin: JSON.parse(run.stdin) };
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`recorder ran fewer than ${count} times`);
}

/** The part of the Pi and OMP extension API the plugin uses. */
function agent(sessionId = "session-1") {
  const handlers = new Map();
  return {
    api: { on: (event, handler) => handlers.set(event, handler) },
    events: () => [...handlers.keys()],
    input: (event) => handlers.get("input")({ type: "input", ...event }, { sessionManager: { getSessionId: () => sessionId } }),
  };
}

describe("extension", () => {
  test("places each plugin in its harness's user plugin directory", () => {
    const at = (kind, env = {}) => extension(kind, { home, env, node: NODE, recorder }).path;
    expect(at("pi")).toBe(join(home, ".pi", "agent", "extensions", "lane-prompt-hook-pi.js"));
    expect(at("omp")).toBe(join(home, ".omp", "agent", "extensions", "lane-prompt-hook-omp.js"));
    expect(at("opencode")).toBe(join(home, ".config", "opencode", "plugins", "lane-prompt-hook-opencode.js"));
  });

  test("follows the variables that move those directories", () => {
    const at = (kind, env) => dirname(extension(kind, { home, env, node: NODE, recorder }).path);
    const moved = join(root, "moved agent");
    expect(at("pi", { PI_CODING_AGENT_DIR: moved })).toBe(join(moved, "extensions"));
    expect(at("pi", { PI_CODING_AGENT_DIR: "~/alt agent" })).toBe(join(home, "alt agent", "extensions"));
    expect(at("pi", { PI_CODING_AGENT_DIR: "relative/agent" })).toBe(join(home, ".pi", "agent", "extensions"));
    expect(at("omp", { PI_CODING_AGENT_DIR: moved })).toBe(join(moved, "extensions"));
    expect(at("omp", { PI_CONFIG_DIR: ".omp-alt" })).toBe(join(home, ".omp-alt", "agent", "extensions"));
    expect(at("omp", { OMP_PROFILE: "work", PI_CODING_AGENT_DIR: moved })).toBe(join(home, ".omp", "profiles", "work", "agent", "extensions"));
    expect(at("omp", { PI_PROFILE: "legacy" })).toBe(join(home, ".omp", "profiles", "legacy", "agent", "extensions"));
    expect(at("omp", { OMP_PROFILE: "", PI_PROFILE: "legacy" })).toBe(join(home, ".omp", "agent", "extensions"));
    expect(at("omp", { OMP_PROFILE: "default" })).toBe(join(home, ".omp", "agent", "extensions"));
    expect(at("opencode", { XDG_CONFIG_HOME: join(root, "xdg config") })).toBe(join(root, "xdg config", "opencode", "plugins"));
    expect(at("opencode", { OPENCODE_CONFIG_DIR: moved, XDG_CONFIG_HOME: join(root, "xdg config") })).toBe(join(moved, "plugins"));
  });

  test("marks every plugin on its first line and rejects other harnesses", () => {
    for (const kind of ["pi", "omp", "opencode"]) {
      expect(extension(kind, { home, env: {}, node: NODE, recorder }).content.split("\n")[0]).toBe("// lane-prompt-hook v1");
    }
    expect(() => extension("claude", { home, env: {}, node: NODE, recorder })).toThrow("No prompt extension for claude");
  });
});

describe.each(["pi", "omp"])("%s plugin", (kind) => {
  test("sends a submitted prompt and its session to the recorder", async () => {
    const host = agent("01a26c8d-ba8c-77c2-aee0-37572b7db35d");
    (await load(kind))(host.api);
    expect(host.events()).toEqual(["input"]);

    expect(host.input({ text: PROMPT, source: "interactive" })).toBeUndefined();

    expect(await recorded(1)).toEqual([
      { argv: [kind], stdin: { prompt: PROMPT, session_id: "01a26c8d-ba8c-77c2-aee0-37572b7db35d" }, tag: "inherited" },
    ]);
  });

  test("skips text an extension injected and empty input", async () => {
    const host = agent();
    (await load(kind))(host.api);

    host.input({ text: "written by an extension", source: "extension" });
    host.input({ text: "   ", source: "interactive" });
    host.input({ text: "typed over rpc", source: "rpc" });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await recorded(1)).map((run) => run.stdin.prompt)).toEqual(["typed over rpc"]);
  });

  test("returns normally when the recorder or the session is missing", async () => {
    const host = agent();
    (await load(kind, { node: join(root, "no such node") }))(host.api);
    expect(host.input({ text: PROMPT, source: "interactive" })).toBeUndefined();

    const handlers = new Map();
    (await load(kind, { home: join(root, "second home") }))({ on: (event, handler) => handlers.set(event, handler) });
    expect(handlers.get("input")({ text: "no session manager", source: "interactive" }, {})).toBeUndefined();
    expect(handlers.get("input")(undefined, undefined)).toBeUndefined();

    expect(await recorded(1)).toEqual([{ argv: [kind], stdin: { prompt: "no session manager", session_id: "" }, tag: "inherited" }]);
  });
});

describe("opencode plugin", () => {
  /** OpenCode 2 passes `setup` a context whose session domain registers hooks and reads sessions. */
  function v2(sessions) {
    const hooks = new Map();
    const ctx = {
      session: {
        hook: async (name, callback) => void hooks.set(name, callback),
        get: async ({ sessionID }) => {
          if (!(sessionID in sessions)) throw new Error("no such session");
          return { id: sessionID, ...sessions[sessionID] };
        },
      },
    };
    return { ctx, prompt: (sessionID, text) => hooks.get("prompt")({ sessionID, messageID: "msg_1", prompt: { text, files: [] }, delivery: "steer" }) };
  }

  /** OpenCode 1 passes `server` an SDK client and reads hooks from the object it returns. */
  function v1(sessions) {
    return { client: { session: { get: async ({ path }) => ({ data: sessions[path.id] && { id: path.id, ...sessions[path.id] } }) } } };
  }

  test("exports one definition both OpenCode plugin APIs accept", async () => {
    const plugin = await load("opencode");
    expect(typeof plugin).toBe("object");
    expect(plugin.id).toBe("lane.prompt-hook");
    expect(Object.keys(plugin).sort()).toEqual(["id", "server", "setup"]);
  });

  test("records a prompt admitted by OpenCode 2", async () => {
    const host = v2({ ses_root: {} });
    expect(await (await load("opencode")).setup(host.ctx)).toBeUndefined();

    expect(host.prompt("ses_root", PROMPT)).toBeUndefined();

    expect(await recorded(1)).toEqual([{ argv: ["opencode"], stdin: { prompt: PROMPT, session_id: "ses_root" }, tag: "inherited" }]);
  });

  test("skips an OpenCode 2 subagent session and keeps a prompt whose session lookup fails", async () => {
    const host = v2({ ses_root: {}, ses_child: { parentID: "ses_root" } });
    await (await load("opencode")).setup(host.ctx);

    host.prompt("ses_child", "task the agent wrote");
    host.prompt("ses_unknown", "lookup fails");

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await recorded(1)).map((run) => run.stdin)).toEqual([{ prompt: "lookup fails", session_id: "ses_unknown" }]);
  });

  test("records the user's text parts from an OpenCode 1 chat.message", async () => {
    const hooks = await (await load("opencode")).server(v1({ ses_root: {}, ses_child: { parentID: "ses_root" } }));
    expect(Object.keys(hooks)).toEqual(["chat.message"]);
    const parts = [
      { type: "text", text: PROMPT },
      { type: "text", text: "added by the system", synthetic: true },
      { type: "text", text: "hidden", ignored: true },
      { type: "file", url: "file:///tmp/a.txt" },
      { type: "text", text: "second  part" },
    ];

    expect(await hooks["chat.message"]({ sessionID: "ses_child" }, { message: {}, parts: [{ type: "text", text: "subagent task" }] })).toBeUndefined();
    expect(await hooks["chat.message"]({ sessionID: "ses_root" }, { message: {}, parts: [{ type: "text", text: "synthetic only", synthetic: true }] })).toBeUndefined();
    expect(await hooks["chat.message"]({ sessionID: "ses_root" }, { message: {}, parts })).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await recorded(1)).toEqual([
      { argv: ["opencode"], stdin: { prompt: `${PROMPT}\nsecond  part`, session_id: "ses_root" }, tag: "inherited" },
    ]);
  });

  test("never throws into OpenCode when the host objects are not what it expects", async () => {
    const plugin = await load("opencode", { node: join(root, "no such node") });
    expect(await plugin.setup({})).toBeUndefined();
    const host = v2({ ses_root: {} });
    await plugin.setup(host.ctx);
    expect(host.prompt("ses_root", PROMPT)).toBeUndefined();
    const hooks = await plugin.server({});
    expect(await hooks["chat.message"](undefined, undefined)).toBeUndefined();
    expect(await hooks["chat.message"]({ sessionID: "ses_root" }, { parts: [{ type: "text", text: PROMPT }] })).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(out)).toBe(false);
  });
});
