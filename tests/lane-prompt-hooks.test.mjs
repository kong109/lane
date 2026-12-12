import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultContext } from "../scripts/lib/context.mjs";
import { encodeRef } from "../scripts/lib/drivers/rex.mjs";
import { loadPromptHistory } from "../scripts/lib/dashboard/prompt-history.mjs";

const cli = fileURLToPath(new URL("../scripts/lane.mjs", import.meta.url));
const win = process.platform === "win32";
let home, env, bin, recorder, state;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lane's hooks "));
  bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of ["claude", "agy", "vibe", "pi"]) writeFileSync(join(bin, name + (win ? ".cmd" : "")), "", { mode: 0o700 });
  env = { ...process.env, HOME: home, USERPROFILE: home, REX_BLOCK: "block:one", XDG_CONFIG_HOME: join(home, ".config"),
    PATH: bin + (win ? ";" : ":") + process.env.PATH };
  for (const key of ["TMUX", "TMUX_PANE", "HERDR_PANE_ID", "TUIOS_PANE_ID", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "CODEX_HOME"]) delete env[key];
  recorder = join(home, ".local", "share", "lane", "prompt-hooks", "record.mjs");
  state = join(home, ".local", "state", "lane", "prompt-hooks");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(...args) {
  return spawnSync("node", [cli, "prompt-hooks", ...args, "--json"], { cwd: home, env, encoding: "utf8" });
}

function ok(...args) {
  const res = run(...args);
  expect(res.status, res.stderr + res.stdout).toBe(0);
  return JSON.parse(res.stdout);
}

function submit(kind, payload, extra = {}) {
  const input = JSON.stringify(payload);
  const result = spawnSync("node", [recorder, kind], { cwd: home, env: { ...env, ...extra }, input, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({});
  expect(result.stderr).toBe("");
}

async function history(kind, { pane = "block:one", pid = process.pid, screen = "" } = {}) {
  const local = defaultContext({ home, env, cwd: home }).local;
  const context = defaultContext({ home, env, cwd: home, local: {
    ...local,
    exec: (argv, options) => argv[0].endsWith("rex") ?
      Promise.resolve({ code: 0, stdout: JSON.stringify({ foreground: { pid, name: kind } }) }) : local.exec(argv, options),
  }, driverFor: async () => ({ capture: async () => screen }) });
  const session = encodeRef({ v: 1, kind: "pane", host: null, sessionId: "s", windowId: "w", blockId: pane });
  return (await loadPromptHistory(context, { mux: "rex", host: "local", session, kind })).entries;
}

test("install twice, check, and remove preserve foreign hooks and settings", () => {
  const path = join(home, ".claude", "settings.json");
  const previous = { theme: "light", hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "some-other-tool" }] }] } };
  mkdirSync(join(home, ".claude"));
  writeFileSync(path, JSON.stringify(previous));
  expect(ok("install", "--dry-run", "claude")[0].status).toBe("would install");
  expect(existsSync(recorder)).toBe(false);
  expect(ok("install", "claude")[0].status).toBe("installed");
  const once = readFileSync(path, "utf8");
  expect(once).toContain("record.mjs");
  expect(ok("install", "claude")).toEqual(ok("status", "claude"));
  expect(readFileSync(path, "utf8")).toBe(once);
  ok("remove", "claude");
  ok("remove", "claude");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(previous);
  expect(ok("status", "claude")[0].status).toBe("absent");
});

test("invalid settings are neither rewritten nor printed, other selected agents continue", () => {
  const path = join(home, ".claude", "settings.json");
  mkdirSync(join(home, ".claude"));
  writeFileSync(path, "{invalid-private-value");
  const res = run("install", "claude", "vibe");
  expect(res.status).toBe(1);
  expect(res.stdout + res.stderr).not.toContain("invalid-private-value");
  expect(readFileSync(path, "utf8")).toBe("{invalid-private-value");
  expect(ok("status", "vibe")[0].status).toBe("installed");
});

test("a submitted prompt reaches H for exactly its live pane, kind and conversation", async () => {
  ok("install", "agy", "pi");
  submit("agy", { lastUserInput: "old topic", conversationId: "before" });
  submit("agy", { lastUserInput: "new topic", conversationId: "after", other: "never record me" });
  submit("agy", { lastUserInput: "new topic", conversationId: "after" });
  submit("agy", { lastUserInput: "what next?", conversationId: "after" });
  const entries = await history("agy");
  expect(entries.map(e => e.text)).toEqual(["what next?", "new topic"]);
  expect(entries.every(e => e.timestamp > 0 && e.line === null)).toBe(true);
  expect(await history("agy", { pane: "block:two" })).toEqual([]);
  expect(await history("agy", { pid: 987654321 })).toEqual([]);
  expect(await history("pi")).toEqual([]);
  for (const file of readdirSync(state)) {
    const path = join(state, file);
    expect(readFileSync(path, "utf8")).not.toContain("never record me");
    if (!win) expect(statSync(path).mode & 0o077).toBe(0);
  }
  ok("remove", "agy");
  submit("agy", { lastUserInput: "after removal", conversationId: "after" });
  expect(await history("agy")).toEqual([]);
});

test("matched prompts use current physical rows, and stale coordinates are discarded", async () => {
  ok("install", "pi");
  submit("pi", { session_id: "abc", prompt: "show diff" });
  const view = await history("pi", { screen: "prefix\n❯ show diff\n• result" });
  expect(view).toHaveLength(1);
  expect(view[0].line).toBe(1);
  expect(view[0].timestamp).toBeGreaterThan(0);
  expect((await history("pi", { screen: "only the result" }))[0].line).toBeNull();
});

test("nothing is recorded outside a pane or for a non-user event", () => {
  ok("install", "vibe");
  submit("vibe", { prompt: "no pane" }, { REX_BLOCK: "" });
  submit("vibe", { prompt: "subagent", parent_session_id: "parent" });
  submit("vibe", { response: "model output" });
  expect(existsSync(state)).toBe(false);
});

test("Antigravity records repeated turns once each, skipping follow-up model calls", async () => {
  ok("install", "agy");
  for (const invocationNum of [0, 1, 2, 0]) {
    submit("agy", { invocationNum, conversationId: "one", lastUserInput: "continue" });
  }
  expect((await history("agy")).map(e => e.text)).toEqual(["continue", "continue"]);
});

test("a recorder checked out with Windows line endings supports another agent", () => {
  ok("install", "claude");
  writeFileSync(recorder, readFileSync(recorder, "utf8").replace(/\r?\n/g, "\r\n"));
  expect(ok("install", "pi")[0].status).toBe("installed");
  expect(ok("status", "claude")[0].status).toBe("installed");
});

test.skipIf(process.env.LANE_MUSE_E2E !== "1")("Muse echo sends a prompt to the installed recorder", () => {
  Object.assign(env, {
    APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "data"),
    XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    MUSE_NO_AUTO_UPDATE: "1", TBH_DISABLE_TELEMETRY: "1", TBH_DISABLE_DEFAULT_PLUGIN_INSTALL: "1",
  });
  delete env.TBH_MANAGED_HOOKS_PATH;
  ok("install", "muse");
  const result = spawnSync('muse exec --provider echo "synthetic prompt"', {
    shell: true, cwd: home, env, encoding: "utf8", input: "", timeout: 25000,
  });
  expect(result.status).toBe(0);
  const files = readdirSync(state);
  expect(files).toHaveLength(1);
  const record = JSON.parse(readFileSync(join(state, files[0]), "utf8"));
  expect(record.events.map(e => e.text)).toEqual(["synthetic prompt"]);
});

function refresh() {
  const scripts = join(cli, "..");
  const result = spawnSync("node", [join(scripts, "install-release.mjs"), join(scripts, ".."), "--no-rex"], {
    env: { ...env, XDG_DATA_HOME: join(home, "data"), LOCALAPPDATA: join(home, "data") }, cwd: home, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
}

test("an upgrade respects disabling Antigravity and removing a Claude hook", () => {
  ok("install", "agy", "claude");
  const path = join(home, ".gemini", "config", "hooks.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config["lane-prompt-capture"].enabled = false;
  writeFileSync(path, JSON.stringify(config));
  const settings = join(home, ".claude", "settings.json");
  writeFileSync(settings, "{}");
  refresh();
  expect(readFileSync(path, "utf8")).toBe(JSON.stringify(config));
  expect(readFileSync(settings, "utf8")).toBe("{}");
  expect(ok("status", "agy")[0].status).toBe("outdated");
});

test("an upgrade migrates a previous Node command without duplicates", () => {
  ok("install", "claude");
  const flag = join(recorder, "..", "claude.enabled");
  const settings = join(home, ".claude", "settings.json");
  const current = JSON.parse(readFileSync(flag, "utf8")).command;
  for (const path of [flag, settings]) {
    const content = readFileSync(path, "utf8").replace(JSON.stringify(current), '"stale-node command"');
    writeFileSync(path, content);
  }
  expect(ok("status", "claude")[0].status).toBe("outdated");
  refresh();
  expect(ok("status", "claude")[0].status).toBe("installed");
  const groups = JSON.parse(readFileSync(settings, "utf8")).hooks.UserPromptSubmit;
  expect(groups.flatMap(g => g.hooks.map(h => h.command))).toEqual([current]);
});
