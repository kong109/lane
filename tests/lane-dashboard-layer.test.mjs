// Tests for scripts/rex/lane-dashboard.lua, the Rex action that opens the
// dashboard in a floating layer. They run a Rex server of their own, with the
// Lua file loaded the way a user loads it, and a stand-in for `lane`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LUA = fileURLToPath(new URL("../scripts/rex/lane-dashboard.lua", import.meta.url));
const SHELL = "com.superlogical.terminal.shell";
const REX_APP_BIN = join(
  homedir(),
  "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current",
  "Rex Server.app/Contents/MacOS/rex",
);

// The stand-in records how it was started, then waits for q as the dashboard
// does. --fail exits in the shell wrapper, fast enough that Rex treats it as a
// failure at startup and keeps the block open.
const FAKE_LANE = `
import { renameSync, writeFileSync } from "node:fs";
const [callsDir, ...argv] = process.argv.slice(2);
const file = callsDir + "/" + process.env.REX_BLOCK + ".json";
const call = { argv, cwd: process.cwd(), origin: process.env.LANE_REX_ORIGIN_BLOCK ?? null };
writeFileSync(file + ".tmp", JSON.stringify(call));
renameSync(file + ".tmp", file);
process.stdout.write("fake lane dashboard\\n");
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  if (chunk.toString().includes("q")) process.exit(0);
});
`;

function findRex() {
  if (process.platform === "win32") return null;
  const works = (bin) => spawnSync(bin, ["--autostart=false", "version"], { stdio: "ignore" }).status === 0;
  return ["rex", REX_APP_BIN].find(works) ?? null;
}

function shellQuote(text) {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

async function waitUntil(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A Rex server on its own socket and state, with the Lua file as its config. */
async function startRex(rexBin) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-rex-")));
  const dirs = Object.fromEntries(
    ["config", "state", "home", "calls", "project"].map((name) => [name, join(root, name)]),
  );
  for (const dir of Object.values(dirs)) mkdirSync(dir);

  // Use the same loader and binding as the installer.
  copyFileSync(LUA, join(dirs.config, "lane-dashboard.lua"));
  writeFileSync(join(dirs.config, "init.lua"), 'require("lane-dashboard")\nrex.bind("shift+cmd+k", "lane_dashboard")\n');

  const fakeLane = join(root, "fake-lane");
  writeFileSync(join(root, "fake-lane.mjs"), FAKE_LANE);
  writeFileSync(
    fakeLane,
    [
      "#!/bin/sh",
      'case " $* " in *" --fail "*) echo "fake lane: failed" >&2; exit 1 ;; esac',
      `exec ${shellQuote(process.execPath)} ${shellQuote(join(root, "fake-lane.mjs"))} ${shellQuote(dirs.calls)} "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeLane, 0o755);

  // Nothing here may reach the Rex server of whoever runs the tests: no
  // inherited Rex identity, no real home, and the server's own address for
  // its panes, which inherit this environment.
  const url = `unix://${join(root, "s.sock")}`;
  const env = { ...process.env, HOME: dirs.home, REX_SERVER: url, LANE_BIN: fakeLane };
  for (const name of Object.keys(env)) {
    if ((name.startsWith("REX_") && name !== "REX_SERVER") || name.startsWith("XDG_")) delete env[name];
  }

  const cli = (args, { input, check = true } = {}) => {
    const result = spawnSync(rexBin, ["--autostart=false", "-S", url, ...args], { env, input, encoding: "utf8" });
    if (check && result.status !== 0) {
      throw new Error(`rex ${args.join(" ")} failed: ${result.stderr || result.error}`);
    }
    return result;
  };
  const api = (method, args = {}) => JSON.parse(cli(["api", "call", method, "-"], { input: JSON.stringify(args) }).stdout || "{}");

  const log = openSync(join(root, "server.log"), "w");
  const server = spawn(
    rexBin,
    ["server", "run", "--listen", url, "--state-dir", dirs.state, "--restore=false", "--config", join(dirs.config, "init.lua")],
    { env, stdio: ["ignore", log, log] },
  );
  const exited = new Promise((resolve) => server.once("exit", resolve));

  // The server is stopped by its process, never with `rex server stop`.
  const stop = async () => {
    server.kill("SIGTERM");
    const killer = setTimeout(() => server.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(killer);
    rmSync(root, { recursive: true, force: true });
  };

  try {
    await waitUntil(() => {
      if (server.exitCode !== null) throw new Error(`Rex server exited:\n${readFileSync(join(root, "server.log"), "utf8")}`);
      return cli(["whoami", "--json"], { check: false }).status === 0;
    }, 15_000);
  } catch (error) {
    await stop();
    throw error;
  }

  const shell = { block: { flavor: SHELL, options: { shell: "none", login: false, command: ["/bin/sh"], cwd: dirs.project } } };

  return {
    cli,
    api,
    stop,
    project: dirs.project,
    shell,
    split: { split: { direction: "horizontal", before: shell, after: shell } },

    /** Creates a session with one window per layout. Returns its id and each window's blocks. */
    session(...layouts) {
      const created = api("session.create", { label: "test", initial_windows: layouts.map((layout) => ({ layout })) });
      return { id: created.session_id, windows: created.initial_windows };
    },

    windows(session) {
      return api("session.view", { session_id: session }).windows;
    },

    floating(session, windowId) {
      return this.windows(session)
        .filter((window) => windowId === undefined || window.window_id === windowId)
        .flatMap((window) => window.layers.filter((layer) => layer.kind === "floating"));
    },

    /** Runs the action as a key press in `block` would, and returns the Rex CLI result. */
    run(session, { block, args } = {}) {
      const command = ["do", "-s", session, "lane_dashboard", "--json"];
      if (block !== undefined) command.push("-b", block);
      if (args !== undefined) command.push("--args", JSON.stringify({ args }));
      return cli(command, { check: false });
    },

    open(session, options) {
      const result = this.run(session, options);
      if (result.status !== 0) throw new Error(`lane_dashboard failed: ${result.stderr}`);
      return JSON.parse(result.stdout);
    },

    /** How the stand-in `lane` in `block` was started, once it has started. */
    call(block) {
      const file = join(dirs.calls, `${block}.json`);
      return waitUntil(() => {
        try {
          return JSON.parse(readFileSync(file, "utf8"));
        } catch {
          return null;
        }
      });
    },

    lastExit(block) {
      return JSON.parse(cli(["block", "call", "-b", block, "process"]).stdout).last_exit ?? null;
    },
  };
}

const rexBin = findRex();

describe.skipIf(rexBin === null)("Rex dashboard layer (needs the rex CLI)", () => {
  /** @type {Awaited<ReturnType<typeof startRex>>} */
  let rex;

  beforeAll(async () => {
    rex = await startRex(rexBin);
  });

  afterAll(async () => {
    await rex?.stop();
  });

  test('require("lane-dashboard") defines the action without taking the Split Down shortcut', () => {
    const keymap = JSON.parse(rex.cli(["keymap", "--json"]).stdout);

    expect(keymap.diagnostics).toEqual([]);
    expect(keymap.bindings.map(({ keys, action }) => ({ keys, action }))).toEqual([{ keys: ["shift+cmd+k"], action: "lane_dashboard" }]);
    const action = keymap.actions.find(({ name }) => name === "lane_dashboard");
    expect(action).toMatchObject({ kind: "lua", title: "Lane: Open Dashboard", category: "Lane" });
    expect(action.args.properties).toEqual({ args: { type: "array" } });
    expect(action.args.required ?? []).toEqual([]);
  });

  test("opens one focused layer that runs `lane dashboard` from the pane it was opened in", async () => {
    const session = rex.session(rex.split);
    const [origin] = session.windows[0].block_ids;
    rex.api("session.focus_block", { session_id: session.id, block_id: origin });

    const opened = rex.open(session.id);

    const [window] = rex.windows(session.id);
    const [layer, ...others] = rex.floating(session.id);
    expect(others).toEqual([]);
    expect(layer.layer_id).toBe(opened.layer_id);
    expect(layer.bounds).toEqual([0.05, 0.05, 0.9, 0.9]);
    expect(layer.blocks.map(({ block_id, label, flavor }) => ({ block_id, label, flavor }))).toEqual([
      { block_id: opened.block_id, label: "lane-dashboard", flavor: SHELL },
    ]);
    expect(window.focused_block_id).toBe(opened.block_id);
    expect(await rex.call(opened.block_id)).toEqual({ argv: ["dashboard"], cwd: rex.project, origin });

    const again = rex.open(session.id, { args: ["--tab", "worktrees"] });
    expect(again).toEqual({ block_id: opened.block_id });
    expect(rex.floating(session.id)).toHaveLength(1);

    await waitUntil(() => rex.cli(["capture", "-b", opened.block_id, "--trim"]).stdout.includes("fake lane dashboard"));
    rex.cli(["send", "-b", opened.block_id, "q"]);
    await waitUntil(() => rex.floating(session.id).length === 0);
  });

  test("hands its args to `lane dashboard` unchanged", async () => {
    const session = rex.session(rex.shell);
    const args = ["--tab", "worktrees", "--mux", "a b;$(exit 1)", "'\"\\", ""];

    const opened = rex.open(session.id, { args });

    expect((await rex.call(opened.block_id)).argv).toEqual(["dashboard", ...args]);
  });

  test("refuses args that are not strings and opens nothing", () => {
    const session = rex.session(rex.shell);

    const result = rex.run(session.id, { args: ["--preview-size", 40] });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("lane_dashboard: args must be an array of strings");
    expect(rex.floating(session.id)).toEqual([]);
  });

  test("replaces a dashboard that exited instead of focusing it", async () => {
    const session = rex.session(rex.shell);
    const dead = rex.open(session.id, { args: ["--fail"] });
    await waitUntil(() => rex.lastExit(dead.block_id) !== null);
    expect(rex.floating(session.id)).toHaveLength(1);

    const fresh = rex.open(session.id);

    expect(fresh.block_id).not.toBe(dead.block_id);
    const layers = rex.floating(session.id);
    expect(layers.map((layer) => layer.blocks.map((block) => block.block_id))).toEqual([[fresh.block_id]]);
    expect((await rex.call(fresh.block_id)).argv).toEqual(["dashboard"]);
  });

  test("opens in the tab of the pane it was run from, not the session's active tab", async () => {
    const session = rex.session(rex.shell, rex.shell);
    const [active, other] = session.windows;
    rex.api("session.focus_window", { session_id: session.id, window_id: active.window_id });

    const opened = rex.open(session.id, { block: other.block_ids[0] });

    expect(rex.floating(session.id, active.window_id)).toEqual([]);
    const [layer] = rex.floating(session.id, other.window_id);
    expect(layer.blocks.map((block) => block.block_id)).toEqual([opened.block_id]);
    expect((await rex.call(opened.block_id)).origin).toBe(other.block_ids[0]);
  });

  test("gives each tab its own dashboard", () => {
    const session = rex.session(rex.shell, rex.shell);
    const [first, second] = session.windows;

    const one = rex.open(session.id, { block: first.block_ids[0] });
    const two = rex.open(session.id, { block: second.block_ids[0] });

    expect(two.block_id).not.toBe(one.block_id);
    expect(rex.floating(session.id, first.window_id)).toHaveLength(1);
    expect(rex.floating(session.id, second.window_id)).toHaveLength(1);
  });
});
