import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { dashboardTerminal, until } from "./dashboard-terminal.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { act, capture, cleanCapture, GUIDE_URL, inputFor } from "../scripts/lib/dashboard/actions.mjs";
import { pickApp, REFUSED_MESSAGE } from "../scripts/lib/dashboard/actions-rex.mjs";
import * as herdrRefs from "../scripts/lib/drivers/herdr.mjs";
import { createDriver as createRexDriver, decodeRef, encodeRef } from "../scripts/lib/drivers/rex.mjs";
import { createTestDriver } from "../scripts/lib/drivers/test.mjs";
import * as tuiosRefs from "../scripts/lib/drivers/tuios.mjs";
import { projectOf, readLane, writeLane, writePointer } from "../scripts/lib/lanes.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Lane Test",
  GIT_AUTHOR_EMAIL: "lane-test@example.com",
  GIT_COMMITTER_NAME: "Lane Test",
  GIT_COMMITTER_EMAIL: "lane-test@example.com",
};

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function branchExists(repo, branch) {
  return spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, env: GIT_ENV })
    .status === 0;
}

async function writeRelFile(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

async function withTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lane-dash-actions-")));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initRepo(repoDir) {
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  await writeRelFile(repoDir, "README.md", "hello\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

async function addWorktree(repoDir, wtDir, branch) {
  git(repoDir, ["worktree", "add", "-b", branch, wtDir, "main"]);
  return realpath(wtDir);
}

async function commitFile(wtDir, relPath, content) {
  await writeRelFile(wtDir, relPath, content);
  git(wtDir, ["add", relPath]);
  git(wtDir, ["commit", "-m", `add ${relPath}`]);
}

/**
 * A context whose home, config, state and agent settings all live under
 * `root`, so no test reads or writes the real user's files.
 */
function makeContext({ root, cwd, driver = createTestDriver() }) {
  const home = join(root, "home");
  const configDir = join(root, "xdg-config", "lane");
  const stateDir = join(root, "xdg-state", "lane");
  const stubBin = join(root, "stub-bin");
  for (const dir of [home, configDir, stateDir, stubBin, join(root, "claude-config")]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const agent of ["claude", "codex"]) {
    const stub = join(stubBin, agent);
    if (!existsSync(stub)) {
      writeFileSync(stub, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(stub, 0o755);
    }
  }
  const env = { ...process.env };
  for (const key of ["TMUX", "TMUX_PANE", "TUIOS_ENV", "HERDR_ENV", "HERDR_PANE_ID", "REX_SERVER", "REX_SESSION", "REX_BIN_DIR"]) {
    delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    CLAUDE_CONFIG_DIR: join(root, "claude-config"),
    REX_BLOCK: "block:test-caller",
    LANE_POLL_MS: "5",
    PATH: `${process.env.PATH ?? ""}${delimiter}${stubBin}`,
  });

  let stdout = "";
  let stderr = "";
  const ctx = defaultContext({
    cwd,
    home,
    env,
    dirs: { config: configDir, state: stateDir },
    driverFor: async () => driver,
    stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
    stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
  });
  return { ctx, driver, printed: () => stdout + stderr };
}

async function seedLane(ctx, repo, wt, overrides = {}) {
  const lane = {
    handle: "alpha",
    project: await projectOf(ctx.local, repo),
    host: "local",
    mux: "rex",
    worktree: wt,
    branch: "feat-alpha",
    base: "main",
    agent: "claude",
    session: null,
    launch: { at: "2026-12-08T00:00:00.000Z", prompted: false },
    epoch: "test-epoch-1",
    extraWindows: [],
    mode: "window",
    target: null,
    parentSession: null,
    headless: false,
    homecoming: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
  await writeLane(ctx.local, lane);
  await writePointer(ctx, lane);
  return lane;
}

function openWindow(driver, name, cwd) {
  return driver.open(null, { name, cwd, mode: "window", focus: false, windows: [{ panes: [{ agent: true }] }] });
}

function rowOf(overrides = {}) {
  return {
    id: "row",
    host: "local",
    project: "repo",
    handle: null,
    path: "",
    branch: null,
    merged: true,
    clean: true,
    age_secs: 0,
    window: false,
    status: null,
    record: "untracked",
    stale: false,
    main: false,
    kept: false,
    lane: null,
    mux: null,
    session: null,
    cwd: null,
    title: "",
    elapsed: null,
    kind: null,
    current: false,
    order: 0,
    base: null,
    git: null,
    pr: null,
    ...overrides,
  };
}

function laneRow(lane, repo, overrides = {}) {
  return rowOf({
    project: lane.project,
    handle: lane.handle,
    path: lane.worktree,
    branch: lane.branch,
    record: "lane",
    lane,
    mux: lane.mux,
    session: lane.session,
    cwd: repo,
    ...overrides,
  });
}

/** A repo with one lane worktree and a context that runs in the main checkout. */
async function laneFixture(tmp, { name = "repo", handle = "alpha", branch = "feat-alpha", session = false } = {}) {
  const repo = await initRepo(join(tmp, name));
  const wt = await addWorktree(repo, join(tmp, `${name}__worktrees`, handle), branch);
  const driver = createTestDriver();
  const ref = session ? await openWindow(driver, `wr-${handle}`, wt) : null;
  const made = makeContext({ root: tmp, cwd: repo, driver });
  const lane = await seedLane(made.ctx, repo, wt, { handle, branch, session: ref });
  return { ...made, repo, wt, lane, ref, row: laneRow(lane, repo) };
}

describe("input", () => {
  test("maps dashboard keys to driver input", () => {
    const key = (name) => inputFor({ type: "key", key: name, raw: "" });
    expect(key("a")).toEqual({ text: "a", paste: false });
    expect(key("é")).toEqual({ text: "é", paste: false });
    expect(key("+")).toEqual({ text: "+", paste: false });
    expect(key(" ")).toEqual({ keys: ["Space"] });
    expect(key("Enter")).toEqual({ keys: ["Enter"] });
    expect(key("Esc")).toEqual({ keys: ["Escape"] });
    expect(key("Tab")).toEqual({ keys: ["Tab"] });
    expect(key("Shift+Tab")).toEqual({ keys: ["BTab"] });
    expect(key("Backspace")).toEqual({ keys: ["BSpace"] });
    expect(key("Delete")).toEqual({ keys: ["DC"] });
    expect(key("PageUp")).toEqual({ keys: ["PPage"] });
    expect(key("PageDown")).toEqual({ keys: ["NPage"] });
    expect(key("Home")).toEqual({ keys: ["Home"] });
    expect(key("Up")).toEqual({ keys: ["Up"] });
    expect(key("Ctrl+c")).toEqual({ keys: ["C-c"] });
    expect(key("Ctrl+C")).toEqual({ keys: ["C-c"] });
    expect(key("Alt+x")).toEqual({ keys: ["M-x"] });
    expect(key("Ctrl+Left")).toEqual({ keys: ["C-Left"] });
    expect(key("Ctrl++")).toEqual({ keys: ["C-+"] });
    expect(key("F5")).toEqual({ keys: ["F5"] });
    expect(key("Bogus")).toBeNull();
    expect(inputFor({ type: "paste", text: "two\nlines" })).toEqual({ text: "two\nlines", paste: true });
    expect(inputFor({ type: "paste", text: "" })).toBeNull();
    expect(inputFor({ type: "mouse" })).toBeNull();
    expect(inputFor(undefined)).toBeNull();
  });

  test("forwards keys, text and pastes to the row's pane without submitting", async () => {
    const driver = createTestDriver({ ignoreSigint: true });
    const ref = await openWindow(driver, "agent", "/tmp");
    const ctx = { driverFor: async () => driver };
    const row = rowOf({ mux: "rex", session: ref });

    driver.setStatus(ref, { state: "idle" });
    await act(ctx, "rex", "input", row, { event: { type: "key", key: "h", raw: "h" } });
    await act(ctx, "rex", "input", row, { event: { type: "key", key: "Enter", raw: "\r" } });
    await act(ctx, "rex", "input", row, { event: { type: "key", key: "Ctrl+c", raw: "\x03" } });
    await act(ctx, "rex", "input", row, { event: { type: "paste", text: "a\nb" } });
    await act(ctx, "rex", "input", row, { event: { type: "mouse" } });

    expect(driver.calls.send).toEqual([
      { session: ref, text: "h", opts: { submit: false, paste: false } },
      { session: ref, text: "a\nb", opts: { submit: false, paste: true } },
    ]);
    expect(driver.calls.keys).toEqual([
      { session: ref, keys: ["Enter"] },
      { session: ref, keys: ["C-c"] },
    ]);
  });

  test("a shell left behind in the same pane receives no input or prompts", async () => {
    const driver = createTestDriver({ id: "tmux" });
    const ref = await openWindow(driver, "agent", "/tmp");
    const ctx = { driverFor: async () => driver };
    const row = rowOf({ handle: "solo", mux: "tmux", session: ref });
    const enter = { type: "key", key: "Enter" };
    driver.setStatus(ref, { state: "blocked" });
    await expect(act(ctx, "tmux", "send", row, { text: "continue" })).rejects.toThrow("waiting for input");
    await act(ctx, "tmux", "input", row, { event: enter });
    driver.setStatus(ref, null);
    for (const event of [enter, { type: "key", key: "a", raw: "a" }, { type: "paste", text: "abc" }]) {
      await expect(act(ctx, "tmux", "input", row, { event })).rejects.toThrow("No agent");
    }
    await expect(act(ctx, "tmux", "send", row, { text: "continue" })).rejects.toThrow("No agent");
    expect(driver.calls.send).toEqual([]);
    expect(driver.calls.keys).toEqual([{ session: ref, keys: ["Enter"] }]);
  });

  test("refuses input for a row without a pane", async () => {
    const ctx = { driverFor: async () => createTestDriver() };
    await expect(
      act(ctx, "rex", "input", rowOf({ handle: "alpha" }), { event: { type: "key", key: "a", raw: "a" } }),
    ).rejects.toThrow("No agent is running in 'alpha'");
  });
});

describe("capture", () => {
  test("keeps colour and drops sequences that act on the terminal", () => {
    const raw = "a\x1b[31mred\x1b[0m\x1b[2J\x1b]0;title\x07b\x1b(Bc\x07\r\nd\x1b[?25l\x9b31m\x1b]52;c;AAAA\x1b\\e\x1b";
    expect(cleanCapture(raw)).toBe("a\x1b[31mred\x1b[0mbc\nd31me");
  });

  test("Rex VT gaps become spaces without replaying cursor movement", () => {
    expect(cleanCapture("bg-under\x1b[8C\x1b[1mTABbright\x1b[0m")).toBe("bg-under        \x1b[1mTABbright\x1b[0m");
    expect(cleanCapture("a\x1b[Cb\x1b[0Cc\x1b[2Dd")).toBe("a b cd");
    expect(cleanCapture("a\x1b[999999999Cb")).toBe("ab");
  });

  test("Rex previews preserve syntax colors without changing ordinary captures", async () => {
    const session = encodeRef({
      v: 1, kind: "pane", host: "box", sessionId: "session:s", windowId: "window:w", blockId: "block:b",
    });
    const styled = "\x1b[1m\x1b[38;2;42;177;218mconst\x1b[0m\r\n\x1b[3m\x1b[38;5;163m123\x1b[0m";
    const calls = [];
    const driver = createRexDriver({
      transport: {
        async run(args) {
          calls.push(args);
          const stdout = args.includes("--format=vt") ? styled + "\x1b[2J\n" : "const\n123\n";
          return { code: 0, stdout, stderr: "" };
        },
      },
    });
    const ctx = { driverFor: async () => driver };
    expect(await capture(ctx, rowOf({ mux: "rex", session }))).toBe(styled.replace("\r\n", "\n"));
    expect(await driver.capture(session, {})).toBe("const\n123\n");
    const plain = ["--autostart=false", "-S", "box", "capture", "-s", "session:s", "-b", "block:b", "--trim", "--unwrap"];
    expect(calls).toEqual([[...plain, "--format=vt"], plain]);
  });

  test("returns the tail of the pane's output and nothing for a row without one", async () => {
    const lines = Array.from({ length: 260 }, (_, i) => `line ${i + 1}`);
    const driver = {
      id: "tmux",
      asked: [],
      async capture(session, opts) {
        this.asked.push({ session, opts });
        return `${lines.join("\n")}\x1b[2J\n\n`;
      },
    };
    const ctx = { driverFor: async () => driver };
    const text = await capture(ctx, rowOf({ mux: "tmux", session: "pane-1" }));
    expect(driver.asked).toEqual([{ session: "pane-1", opts: { lines: 200, styled: true } }]);
    expect(text.split("\n")).toHaveLength(200);
    expect(text.endsWith("line 260")).toBe(true);

    expect(await capture(ctx, rowOf({ mux: "tmux" }))).toBe("");
    expect(await capture(ctx, null)).toBe("");
    const failing = { driverFor: async () => ({ id: "tmux", capture: async () => Promise.reject(new Error("gone")) }) };
    expect(await capture(failing, rowOf({ mux: "tmux", session: "pane-1" }))).toBe("");
  });
});

describe("jump and peek outside Rex", () => {
  test("focuses a running pane through its driver", async () => {
    const driver = createTestDriver({ id: "tmux" });
    const ref = await openWindow(driver, "agent", "/tmp");
    const ctx = { driverFor: async () => driver, env: {} };
    expect(await act(ctx, "tmux", "jump", rowOf({ mux: "tmux", session: ref }))).toBeUndefined();
    await act(ctx, "tmux", "peek", rowOf({ mux: "tmux", session: ref }));
    expect(driver.calls.focus).toEqual([{ session: ref }, { session: ref }]);
  });

  test("an agent whose pane is gone and that no lane owns is not reopened", async () => {
    const driver = createTestDriver({ id: "tmux" });
    const ref = await openWindow(driver, "agent", "/tmp");
    await driver.close(ref);
    const ctx = { driverFor: async () => driver, env: {} };
    await expect(
      act(ctx, "tmux", "jump", rowOf({ handle: "solo", path: "/tmp/solo", mux: "tmux", session: ref })),
    ).rejects.toThrow("The agent in 'solo' is gone");
  });
});

/** A fake `rex` binary: records each call and answers from `answers`. */
function fakeRex(answers) {
  const calls = [];
  const exec = async (argv, opts) => {
    let rest = argv.slice(1);
    expect(rest[0]).toBe("--autostart=false");
    rest = rest.slice(1);
    let host = null;
    if (rest[0] === "-S") {
      host = rest[1];
      rest = rest.slice(2);
    }
    const call = { bin: argv[0], host, args: rest, timeoutMs: opts?.timeoutMs };
    calls.push(call);
    const answer = answers(call);
    if (answer === undefined) throw new Error(`unexpected rex call: ${rest.join(" ")}`);
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  return { calls, exec };
}

const json = (value) => ({ stdout: JSON.stringify(value) });
const resolved = (session, window) =>
  json({ results: [{ status: "resolved", target: { session_id: session, window_id: window } }] });

function rexContext(exec, env = { REX_BLOCK: "block:me" }) {
  const focused = [];
  const closed = [];
  const driver = {
    id: "rex",
    alive: async () => true,
    isCurrent: async () => false,
    focus: async (session) => void focused.push(session),
    close: async (session) => void closed.push(session),
  };
  return { ctx: { env, cwd: "/", local: { os: "macos", exec }, driverFor: async () => driver }, focused, closed };
}

const agentRef = (host = null) =>
  encodeRef({ v: 1, kind: "window", host, sessionId: "session:work", windowId: "window:old", blockId: "block:agent" });

const APP = { client_id: "client:app", info: { kind: "app", label: "desk" }, connection_state: "connected", session_ids: ["session:home"] };
const CLI = { client_id: "client:cli", info: { kind: "cli" }, connection_state: "connected", session_ids: ["session:home"] };

/** Answers for a dashboard in block:me of session:home, tab window:dash, shown by client:app. */
function localAnswers(overrides = {}) {
  return (call) => {
    const [a, b, c, d] = call.args;
    if (a === "api" && c === "target.resolve") {
      const query = JSON.parse(d).queries[0];
      if (query === "block:me") return resolved("session:home", "window:dash");
      if (query === "block:agent") return overrides.agent ?? resolved("session:work", "window:agents");
    }
    if (a === "block" && b === "call") return overrides.size ?? json({ columns: 80, rows: 24, owner: "client:app" });
    if (a === "api" && c === "client.list") return overrides.clients ?? json({ clients: [CLI, APP] });
    if (a === "api" && c === "client.perform") return overrides.perform ?? json({});
    if (a === "block" && b === "focus") return overrides.focus ?? {};
    return undefined;
  };
}

describe("jump and peek in Rex", () => {
  test("asks the app that shows the dashboard to show the pane's tab, then focuses the pane", async () => {
    const rex = fakeRex(localAnswers());
    const { ctx, focused } = rexContext(rex.exec);
    const row = rowOf({ mux: "rex", session: agentRef() });

    expect(await act(ctx, "rex", "jump", row)).toBeUndefined();

    const perform = rex.calls.find((call) => call.args[2] === "client.perform");
    expect(JSON.parse(perform.args[3])).toEqual({
      client_id: "client:app",
      action: "session.select",
      args: { session_id: "session:work", window_id: "window:agents" },
      timeout_ms: 1000,
    });
    expect(perform.host).toBeNull();
    expect(rex.calls.at(-1).args).toEqual(["block", "focus", "-s", "session:work", "block:agent"]);
    expect(rex.calls.find((call) => call.args[1] === "call" && call.args[0] === "block").args).toEqual([
      "block", "call", "-b", "block:me", "size", "{}",
    ]);
    expect(focused).toEqual([]);
  });

  test("a refusal fails with the fix and moves nothing", async () => {
    const rex = fakeRex(
      localAnswers({ perform: { code: 1, stderr: "Error: client.perform: code=refused Remote Control is off" } }),
    );
    const { ctx, focused } = rexContext(rex.exec);
    await expect(act(ctx, "rex", "jump", rowOf({ mux: "rex", session: agentRef() }))).rejects.toThrow(REFUSED_MESSAGE);
    expect(rex.calls.some((call) => call.args[1] === "focus")).toBe(false);
    expect(focused).toEqual([]);
  });

  test("with no app showing the dashboard, the driver's focus runs", async () => {
    for (const overrides of [
      { size: json({ columns: 80, rows: 24, owner: null }) },
      { clients: json({ clients: [CLI, { ...APP, session_ids: ["session:other"] }] }) },
      { clients: json({ clients: [CLI, { ...APP, connection_state: "lost" }] }) },
      { perform: { code: 1, stderr: "timed out waiting for client" } },
    ]) {
      const rex = fakeRex(localAnswers(overrides));
      const { ctx, focused } = rexContext(rex.exec);
      const session = agentRef();
      await act(ctx, "rex", "jump", rowOf({ mux: "rex", session }));
      expect(focused).toEqual([session]);
      expect(rex.calls.some((call) => call.args[1] === "focus")).toBe(false);
    }
  });

  test("outside Rex the driver's focus runs and no app is asked", async () => {
    const rex = fakeRex(localAnswers());
    const { ctx, focused } = rexContext(rex.exec, {});
    const session = agentRef();
    await act(ctx, "rex", "jump", rowOf({ mux: "rex", session }));
    expect(focused).toEqual([session]);
    expect(rex.calls.map((call) => call.args[2])).toEqual(["target.resolve"]);
  });

  test("a pane that Rex no longer has fails", async () => {
    const rex = fakeRex(localAnswers({ agent: json({ results: [{ status: "not_found" }] }) }));
    const { ctx } = rexContext(rex.exec);
    await expect(act(ctx, "rex", "jump", rowOf({ mux: "rex", session: agentRef() }))).rejects.toThrow(
      "The agent's pane is gone",
    );
  });

  test("peek leaves a pane in the dashboard's own tab alone and switches for another tab", async () => {
    const same = fakeRex(localAnswers({ agent: resolved("session:home", "window:dash") }));
    const sameCtx = rexContext(same.exec);
    await act(sameCtx.ctx, "rex", "peek", rowOf({ mux: "rex", session: agentRef() }));
    expect(same.calls.every((call) => call.args[2] === "target.resolve")).toBe(true);
    expect(sameCtx.focused).toEqual([]);

    const other = fakeRex(localAnswers());
    const otherCtx = rexContext(other.exec);
    await act(otherCtx.ctx, "rex", "peek", rowOf({ mux: "rex", session: agentRef() }));
    expect(other.calls.some((call) => call.args[2] === "client.perform")).toBe(true);
    expect(other.calls.at(-1).args).toEqual(["block", "focus", "-s", "session:work", "block:agent"]);
  });

  test("the floating layer never hides its keyboard on peek or a timed-out jump", async () => {
    const env = { REX_BLOCK: "block:me", LANE_REX_ORIGIN_BLOCK: "block:origin" };
    const row = rowOf({ mux: "rex", session: agentRef() });
    const timeout = { code: 1, stderr: "timed out waiting for client" };
    const rex = fakeRex(localAnswers({ perform: timeout }));
    const { ctx, focused } = rexContext(rex.exec, env);
    await expect(act(ctx, "rex", "peek", row)).rejects.toThrow("Enter to jump");
    expect(rex.calls.every((call) => call.args[2] === "target.resolve")).toBe(true);
    await expect(act(ctx, "rex", "jump", row)).rejects.toThrow("did not answer");
    expect(focused).toEqual([]);
    expect(rex.calls.some((call) => call.args[1] === "focus")).toBe(false);

    const same = fakeRex(localAnswers({ agent: resolved("session:home", "window:dash"), perform: timeout }));
    const here = rexContext(same.exec, env);
    await act(here.ctx, "rex", "peek", row);
    expect(same.calls.every((call) => call.args[2] === "target.resolve")).toBe(true);
    await act(here.ctx, "rex", "jump", row);
    expect(same.calls.at(-1).args).toEqual(["block", "focus", "-s", "session:home", "block:agent"]);
  });

  test("a pane on another server goes through the app connected to that server", async () => {
    const remoteApp = { client_id: "client:remote-app", info: { kind: "app", label: "desk" }, connection_state: "connected" };
    const otherApp = { client_id: "client:other-app", info: { kind: "app", label: "laptop" }, connection_state: "connected" };
    const local = localAnswers();
    const rex = fakeRex((call) => {
      if (call.host === null) return local(call);
      const [a, b, c, d] = call.args;
      if (a === "api" && c === "target.resolve") return resolved("session:far", "window:far");
      if (a === "api" && c === "client.list") return json({ clients: [otherApp, remoteApp, CLI] });
      if (a === "api" && c === "client.perform") return json({ request: d });
      if (a === "block" && b === "focus") return {};
      return undefined;
    });
    const { ctx, focused } = rexContext(rex.exec);

    await act(ctx, "rex", "jump", rowOf({ host: "box", mux: "rex", session: agentRef("box-rex") }));

    const perform = rex.calls.find((call) => call.args[2] === "client.perform");
    expect(perform.host).toBe("box-rex");
    expect(perform.timeoutMs).toBe(12000);
    expect(JSON.parse(perform.args[3])).toEqual({
      client_id: "client:remote-app",
      action: "session.select",
      args: { session_id: "session:far", window_id: "window:far" },
      timeout_ms: 10000,
    });
    const last = rex.calls.at(-1);
    expect(last.host).toBe("box-rex");
    expect(last.args).toEqual(["block", "focus", "-s", "session:far", "block:agent"]);
    expect(focused).toEqual([]);
  });

  test("picks the app to switch on another server", () => {
    const app = (id, label, state = "connected") => ({ client_id: id, info: { kind: "app", label }, connection_state: state });
    expect(pickApp({ clients: [app("a", "desk")] }, null, "box")).toBe("a");
    expect(pickApp({ clients: [app("a", "desk"), app("b", "laptop")] }, "laptop", "box")).toBe("b");
    expect(pickApp({ clients: [app("a", "desk"), app("b", "gone", "lost")] }, "missing", "box")).toBe("a");
    expect(() => pickApp({ clients: [CLI] }, null, "box")).toThrow("Rex.app is not connected to box");
    expect(() => pickApp({ clients: [app("a", "desk"), app("b", null)] }, null, "box")).toThrow(
      "2 Rex.app clients are connected to box (desk, b)",
    );
  });

  test("a failed switch on another server is reported and a refusal names the fix", async () => {
    const remoteAnswers = (perform) => (call) => {
      if (call.host === null) return localAnswers()(call);
      const [a, , c] = call.args;
      if (a === "api" && c === "target.resolve") return resolved("session:far", "window:far");
      if (a === "api" && c === "client.list") return json({ clients: [APP] });
      if (a === "api" && c === "client.perform") return perform;
      return undefined;
    };
    const row = rowOf({ host: "box", mux: "rex", session: agentRef("box-rex") });

    const failed = rexContext(fakeRex(remoteAnswers({ code: 1, stderr: "client went away" })).exec);
    await expect(act(failed.ctx, "rex", "jump", row)).rejects.toThrow(
      "Rex.app did not show the session: client went away",
    );
    const refused = rexContext(fakeRex(remoteAnswers({ code: 1, stderr: "code=refused" })).exec);
    await expect(act(refused.ctx, "rex", "jump", row)).rejects.toThrow(REFUSED_MESSAGE);
  });

  test("kill closes only the agent's block", async () => {
    const { ctx, closed } = rexContext(async () => ({ code: 0, stdout: "", stderr: "" }));
    const status = await act(ctx, "rex", "kill", rowOf({ handle: "alpha", mux: "rex", session: agentRef() }));
    expect(status).toBe("Killed the agent in 'alpha'");
    expect(closed).toHaveLength(1);
    expect(decodeRef(closed[0])).toMatchObject({ kind: "pane", sessionId: "session:work", blockId: "block:agent" });
  });
});

describe("kill", () => {
  test("narrows a tmux session to its agent pane before closing it", async () => {
    const closed = [];
    const driver = {
      id: "tmux", alive: async () => true, isCurrent: async () => false,
      close: async (session) => closed.push(session),
    };
    await act({ driverFor: async () => driver }, "tmux", "kill",
      rowOf({ mux: "tmux", session: "tmux:session:$1:%4:123-456" }));
    expect(closed).toEqual(["tmux:pane:%4:%4:123-456"]);
  });

  test("closes the agent's pane and refuses the dashboard's own", async () => {
    const driver = createTestDriver({ id: "tmux" });
    const ref = await openWindow(driver, "agent", "/tmp");
    const ctx = { driverFor: async () => driver };
    const row = rowOf({ handle: "alpha", mux: "tmux", session: ref });

    driver.setCurrent(ref);
    await expect(act(ctx, "tmux", "kill", row)).rejects.toThrow("Cannot kill the pane this dashboard runs in");
    expect(await driver.alive(ref)).toBe(true);

    driver.setCurrent(false);
    expect(await act(ctx, "tmux", "kill", row)).toBe("Killed the agent in 'alpha'");
    expect(await driver.alive(ref)).toBe(false);
    await expect(act(ctx, "tmux", "kill", row)).rejects.toThrow("is gone");
  });

  function refDriver(id) {
    const checked = [];
    const closed = [];
    const driver = {
      id,
      alive: async () => true,
      isCurrent: async (session) => (checked.push(session), false),
      close: async (session) => closed.push(session),
    };
    return { ctx: { driverFor: async () => driver }, checked, closed };
  }

  const herdrRef = (kind, paneId) =>
    herdrRefs.encodeRef({ v: 1, kind, host: null, workspaceId: "w1", tabId: "w1:t1", paneId });
  const tuiosRef = (kind, windowId) =>
    tuiosRefs.encodeRef({
      v: 1, kind, host: null, session: "work", windowId, workspace: 2, paneIds: ["agent-win", "other-win"],
    });

  for (const kind of ["window", "session"]) {
    test(`closes only the agent's pane of a herdr ${kind} ref`, async () => {
      const { ctx, checked, closed } = refDriver("herdr");
      await act(ctx, "herdr", "kill", rowOf({ mux: "herdr", session: herdrRef(kind, "w1:p1") }));
      expect(checked).toEqual(closed);
      expect(closed).toHaveLength(1);
      expect(herdrRefs.decodeRef(closed[0])).toMatchObject({ kind: "pane", workspaceId: "w1", paneId: "w1:p1" });
    });

    test(`closes only the agent's window of a tuios ${kind} ref`, async () => {
      const { ctx, checked, closed } = refDriver("tuios");
      await act(ctx, "tuios", "kill", rowOf({ mux: "tuios", session: tuiosRef(kind, "agent-win") }));
      expect(checked).toEqual(closed);
      expect(closed).toHaveLength(1);
      const target = tuiosRefs.decodeRef(closed[0]);
      expect(target).toMatchObject({ kind: "pane", session: "work", windowId: "agent-win" });
      expect(target.paneIds).toBeUndefined();
    });
  }

  for (const [mux, session] of [
    ["herdr", herdrRef("window", null)],
    ["tuios", tuiosRef("session", null)],
    ["rex", encodeRef({ v: 1, kind: "window", host: null, sessionId: "session:work", windowId: "window:1", blockId: null })],
  ]) {
    test(`refuses a ${mux} ref that names no pane`, async () => {
      const { ctx, checked, closed } = refDriver(mux);
      await expect(act(ctx, mux, "kill", rowOf({ mux, session }))).rejects.toThrow("does not name one pane");
      expect(checked).toEqual([]);
      expect(closed).toEqual([]);
    });
  }
});

describe("remove", () => {
  test("removes a merged lane with its branch, and keeps the branch when asked", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, repo, wt, row, printed } = await laneFixture(tmp);
      expect(await act(ctx, "rex", "remove", row)).toBe("Removed 'alpha'");
      expect(existsSync(wt)).toBe(false);
      expect(branchExists(repo, "feat-alpha")).toBe(false);
      expect(printed()).toBe("");

      const wt2 = await addWorktree(repo, join(tmp, "repo__worktrees", "beta"), "feat-beta");
      const lane2 = await seedLane(ctx, repo, wt2, { handle: "beta", branch: "feat-beta" });
      expect(await act(ctx, "rex", "remove", laneRow(lane2, repo), { keepBranch: true })).toBe("Removed 'beta'");
      expect(existsSync(wt2)).toBe(false);
      expect(branchExists(repo, "feat-beta")).toBe(true);
    });
  }, 30000);

  test("removes an untracked plain worktree", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "elsewhere", "plain"), "plain-branch");
      const { ctx } = makeContext({ root: tmp, cwd: repo });
      const row = rowOf({ path: wt, branch: "plain-branch", cwd: repo });
      expect(await act(ctx, "rex", "remove", row)).toBe("Removed 'plain-branch'");
      expect(existsSync(wt)).toBe(false);
      expect(branchExists(repo, "plain-branch")).toBe(false);
    });
  });

  test("refuses the main worktree, a kept worktree, another controller's lane and the dashboard's own", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, repo, wt, lane, row, driver } = await laneFixture(tmp, { session: true });

      await expect(act(ctx, "rex", "remove", rowOf({ path: repo, branch: "main", main: true, cwd: repo }))).rejects.toThrow(
        "Cannot remove the main worktree",
      );
      await expect(act(ctx, "rex", "remove", rowOf({ path: repo, branch: "main", cwd: repo }))).rejects.toThrow(
        "Cannot remove the main worktree",
      );

      const keepFile = join(git(wt, ["rev-parse", "--absolute-git-dir"]), "lane-keep");
      await writeFile(keepFile, "", "utf8");
      await expect(act(ctx, "rex", "remove", row)).rejects.toThrow("'alpha' is kept");
      await rm(keepFile);

      await expect(act(ctx, "rex", "remove", { ...row, record: "foreign" })).rejects.toThrow(
        "belongs to another Lane controller",
      );

      driver.setCurrent(lane.session);
      await expect(act(ctx, "rex", "remove", row)).rejects.toThrow("this dashboard runs in it");
      driver.setCurrent(false);

      const inside = makeContext({ root: tmp, cwd: join(wt), driver });
      await expect(act(inside.ctx, "rex", "remove", row)).rejects.toThrow("this dashboard runs in it");

      expect(existsSync(wt)).toBe(true);
      expect(branchExists(repo, "feat-alpha")).toBe(true);
      expect(await driver.alive(lane.session)).toBe(true);
    });
  });

  test("refuses the main branch checked out in a linked worktree", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      git(repo, ["checkout", "-b", "side"]);
      const wt = join(tmp, "repo__worktrees", "main-copy");
      git(repo, ["worktree", "add", wt, "main"]);
      const { ctx } = makeContext({ root: tmp, cwd: repo });
      const row = rowOf({ path: await realpath(wt), branch: "main", cwd: repo });
      await expect(act(ctx, "rex", "remove", row)).rejects.toThrow("Cannot delete the main branch ('main')");
      expect(existsSync(wt)).toBe(true);
    });
  });

  test("uncommitted changes need force", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, wt, row } = await laneFixture(tmp);
      await writeRelFile(wt, "scratch.txt", "wip\n");
      await expect(act(ctx, "rex", "remove", row)).rejects.toThrow("uncommitted changes");
      expect(existsSync(wt)).toBe(true);
      expect(await act(ctx, "rex", "remove", row, { force: true })).toBe("Removed 'alpha'");
      expect(existsSync(wt)).toBe(false);
    });
  }, 30000);

  test("unmerged commits are deleted only when the row already showed them", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, repo, wt, row } = await laneFixture(tmp);
      await commitFile(wt, "work.txt", "work\n");

      await expect(act(ctx, "rex", "remove", { ...row, merged: "merged" })).rejects.toThrow("not merged");
      await expect(act(ctx, "rex", "remove", { ...row, merged: null })).rejects.toThrow("not merged");
      expect(existsSync(wt)).toBe(true);
      expect(branchExists(repo, "feat-alpha")).toBe(true);

      await expect(act(ctx, "rex", "remove", {
        ...row, merged: "unmerged", git: { head: "0".repeat(40) },
      })).rejects.toThrow("changed commits");
      expect(branchExists(repo, "feat-alpha")).toBe(true);
      expect(await act(ctx, "rex", "remove", { ...row, merged: "unmerged" })).toBe("Removed 'alpha'");
      expect(existsSync(wt)).toBe(false);
      expect(branchExists(repo, "feat-alpha")).toBe(false);
    });
  }, 30000);

  test("a row that no longer matches its worktree is refused", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, repo, wt, lane, row } = await laneFixture(tmp);

      await expect(act(ctx, "rex", "remove", { ...row, branch: "feat-other" })).rejects.toThrow("changed since the last refresh");
      await expect(act(ctx, "rex", "remove", laneRow({ ...lane, handle: "renamed" }, repo))).rejects.toThrow(
        "changed since the last refresh",
      );
      await expect(act(ctx, "rex", "remove", rowOf({ path: wt, branch: "feat-alpha", cwd: repo }))).rejects.toThrow(
        "changed since the last refresh",
      );
      await expect(act(ctx, "rex", "remove", { ...row, path: join(tmp, "missing") })).rejects.toThrow("is gone");
      await expect(act(ctx, "rex", "remove", null)).rejects.toThrow("Nothing is selected");
      expect(existsSync(wt)).toBe(true);
    });
  });

  test("removes the lane of another project and leaves a same-named lane here alone", async () => {
    await withTempDir(async (tmp) => {
      const here = await laneFixture(tmp, { name: "here" });
      const thereRepo = await initRepo(join(tmp, "there"));
      const thereWt = await addWorktree(thereRepo, join(tmp, "there__worktrees", "alpha"), "feat-alpha");
      const thereLane = await seedLane(here.ctx, thereRepo, thereWt);

      expect(await act(here.ctx, "rex", "remove", laneRow(thereLane, thereRepo))).toBe("Removed 'alpha'");

      expect(existsSync(thereWt)).toBe(false);
      expect(branchExists(thereRepo, "feat-alpha")).toBe(false);
      expect(existsSync(here.wt)).toBe(true);
      expect(branchExists(here.repo, "feat-alpha")).toBe(true);
      expect(await readLane(here.ctx.local, here.wt)).toMatchObject({ handle: "alpha" });
    });
  }, 30000);
});

describe("close", () => {
  test("closes a lane's window and keeps its worktree", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, repo, wt, row, ref, driver, printed } = await laneFixture(tmp, { session: true });
      expect(await act(ctx, "rex", "close", row)).toBe("Closed 'alpha'");
      expect(await driver.alive(ref)).toBe(false);
      expect(existsSync(wt)).toBe(true);
      expect(branchExists(repo, "feat-alpha")).toBe(true);
      expect(printed()).toBe("");
    });
  });

  test("refuses the window the dashboard runs in", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, row, ref, driver } = await laneFixture(tmp, { session: true });
      driver.setCurrent(ref);
      await expect(act(ctx, "rex", "close", row)).rejects.toThrow("this dashboard runs in it");
      expect(await driver.alive(ref)).toBe(true);
    });
  });

  test("closes a window Lane does not track through the driver", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "elsewhere", "plain"), "plain-branch");
      const driver = createTestDriver();
      const ref = await openWindow(driver, "plain", wt);
      const { ctx } = makeContext({ root: tmp, cwd: repo, driver });
      const row = rowOf({ path: wt, branch: "plain-branch", cwd: repo, mux: "rex", session: ref });
      expect(await act(ctx, "rex", "close", row)).toBe("Closed 'plain-branch'");
      expect(await driver.alive(ref)).toBe(false);
      await expect(act(ctx, "rex", "close", { ...row, session: null })).rejects.toThrow("has no open window");
    });
  });
});

describe("jump to a worktree", () => {
  test("opens a lane that has no window and focuses it", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, wt, row, driver, printed } = await laneFixture(tmp);
      expect(await act(ctx, "rex", "jump", row)).toBe("Opened 'alpha'");
      const lane = await readLane(ctx.local, wt);
      expect(typeof lane.session).toBe("string");
      expect(await driver.alive(lane.session)).toBe(true);
      expect(driver.calls.focus).toEqual([{ session: lane.session }]);
      expect(printed()).toBe("");
    });
  }, 30000);

  test("opens an untracked plain worktree, which becomes a lane", async () => {
    await withTempDir(async (tmp) => {
      const repo = await initRepo(join(tmp, "repo"));
      const wt = await addWorktree(repo, join(tmp, "elsewhere", "plain"), "plain-branch");
      const { ctx, driver } = makeContext({ root: tmp, cwd: repo });
      expect(await act(ctx, "rex", "jump", rowOf({ path: wt, branch: "plain-branch", cwd: repo }))).toBe(
        "Opened 'plain-branch'",
      );
      const lane = await readLane(ctx.local, wt);
      expect(lane).toMatchObject({ handle: "plain", branch: "plain-branch" });
      expect(driver.calls.focus).toEqual([{ session: lane.session }]);
    });
  }, 30000);
});

test("add, close, reopen and remove a linked checkout via the terminal", async () => {
  await withTempDir(async tmp => {
    const repo = await initRepo(join(tmp, "app"));
    const wt = join(tmp, "app__worktrees", "topic");
    const { ctx, driver } = makeContext({ root: tmp, cwd: repo });
    await writeFile(join(ctx.dirs.config, "config.yaml"), "dashboard:\n  close_on_jump: false\n");
    const exec = ctx.local.exec;
    ctx.local = {
      ...ctx.local,
      exec(argv, opts) {
        if (["rex", "gh"].includes(argv[0])) return Promise.resolve({ code: 1, stdout: "", stderr: "offline" });
        return exec(argv, opts);
      },
    };
    await dashboardTerminal(ctx, { tab: "worktrees" }, async ({ type, see, rows }) => {
      await see("primary checkout");
      type("a");
      await see("Add Worktree");
      type("topic\r");
      await see("Created 'topic'");
      expect(branchExists(repo, "topic")).toBe(true);
      expect(driver.calls.open[0].opts.focus).toBe(false);
      type("ff");
      await see("Linked only");
      await until(() => rows().length === 1 && rows()[0].branch === "topic" && rows()[0].window, "the new window");
      type("c");
      await see("Close Window");
      type("n");
      await see("Close Window", false);
      const initial = await readLane(ctx.local, wt);
      expect(await driver.alive(initial.session)).toBe(true);
      type("cy");
      await see("Closed 'topic'");
      await until(() => rows()[0]?.window === false, "the closed window");
      expect(await driver.alive(initial.session)).toBe(false);
      expect(existsSync(wt)).toBe(true);
      expect(branchExists(repo, "topic")).toBe(true);
      type("\r");
      await see("Opened 'topic'");
      expect(await driver.alive((await readLane(ctx.local, wt)).session)).toBe(true);
      type("r");
      await see("Remove topic?");
      type("n");
      await see("Remove topic?", false);
      expect(existsSync(wt)).toBe(true);
      type("r");
      await see("Branch will be deleted");
      type("k");
      await see("Branch will be kept");
      type("y");
      await see("Removed 'topic'");
      await until(() => rows().length === 0, "the removed checkout to leave the list");
    });
    expect(existsSync(wt)).toBe(false);
    expect(branchExists(repo, "topic")).toBe(true);
    expect(existsSync(repo)).toBe(true);
  });
}, 30000);

describe("add", () => {
  test("creates a lane in the row's project without leaving the dashboard", async () => {
    await withTempDir(async (tmp) => {
      const here = await initRepo(join(tmp, "here"));
      const there = await initRepo(join(tmp, "there"));
      git(there, ["branch", "release"]);
      await commitFile(there, "main-only.txt", "x\n");
      const { ctx, driver, printed } = makeContext({ root: tmp, cwd: here });
      const row = rowOf({ project: "there", path: there, branch: "main", main: true, cwd: there });

      expect(await act(ctx, "rex", "add", row, { branch: "feat/new", base: "release" })).toBe("Created 'feat/new'");

      const wt = join(tmp, "there__worktrees", "feat-new");
      expect(git(wt, ["branch", "--show-current"])).toBe("feat/new");
      expect(existsSync(join(wt, "main-only.txt"))).toBe(false);
      expect(existsSync(join(tmp, "here__worktrees"))).toBe(false);
      expect(await readLane(ctx.local, wt)).toMatchObject({ handle: "feat-new", base: "release" });
      expect(driver.calls.open).toHaveLength(1);
      expect(driver.calls.open[0].opts.focus).toBe(false);
      expect(printed()).toBe("");
    });
  });

  test("rejects a missing branch, a bad PR number and a remote row without a local checkout", async () => {
    const ctx = { cwd: "/" };
    await expect(act(ctx, "rex", "add", null, {})).rejects.toThrow("Branch name is empty");
    await expect(act(ctx, "rex", "add", null, { branch: "a\x1b[2Jb" })).rejects.toThrow("characters Git does not allow");
    await expect(act(ctx, "rex", "add", null, { pr: "abc" })).rejects.toThrow("PR number must be a positive number");
    await expect(
      act(ctx, "rex", "add", rowOf({ host: "box", project: "demo", path: "/srv/demo" }), { branch: "x" }),
    ).rejects.toThrow("No local checkout of 'demo'");
  });
});

describe("send", () => {
  test("a lane's agent gets the prompt through lane send", async () => {
    await withTempDir(async (tmp) => {
      const { ctx, row, ref, driver } = await laneFixture(tmp, { session: true });
      driver.setStatus(ref, { state: "idle" });
      expect(await act(ctx, "rex", "send", row, { text: "run the tests" })).toBe("Sent to 'alpha'");
      expect(driver.calls.send.at(-1)).toMatchObject({ session: ref, text: "run the tests", opts: { submit: true } });
    });
  });

  test("a pane no lane owns gets the prompt directly, pasted when it has several lines", async () => {
    const driver = createTestDriver({ id: "tmux" });
    const ref = await openWindow(driver, "agent", "/tmp");
    const ctx = { driverFor: async () => driver };
    const row = rowOf({ handle: "solo", mux: "tmux", session: ref });
    driver.setStatus(ref, { state: "idle" });
    await act(ctx, "tmux", "send", row, { text: "one line" });
    await act(ctx, "tmux", "send", row, { text: "two\nlines" });
    expect(driver.calls.send).toEqual([
      { session: ref, text: "one line", opts: { submit: true, paste: false } },
      { session: ref, text: "two\nlines", opts: { submit: true, paste: true } },
    ]);
    await expect(act(ctx, "tmux", "send", row, { text: "  " })).rejects.toThrow("Nothing to send");
  });
});

describe("browser actions", () => {
  function browserContext(os = "macos", result = { code: 0, stdout: "", stderr: "" }) {
    const calls = [];
    return {
      calls,
      ctx: { local: { os, exec: async (argv, opts) => (calls.push({ argv, opts }), result) } },
    };
  }
  const pr = { number: 12, title: "t", url: "https://github.com/acme/demo/pull/12/", state: "open", checks: null, issues: [] };

  test("opens the PR, its checks and the guide", async () => {
    const mac = browserContext("macos");
    expect(await act(mac.ctx, "rex", "openPr", rowOf({ pr }))).toBe("Opened PR #12");
    expect(await act(mac.ctx, "rex", "checks", rowOf({ pr }))).toBe("Opened checks for PR #12");
    expect(await act(mac.ctx, "rex", "guide", null)).toBe(`Opened ${GUIDE_URL}`);
    expect(mac.calls.map((call) => call.argv)).toEqual([
      ["open", "https://github.com/acme/demo/pull/12/"],
      ["open", "https://github.com/acme/demo/pull/12/checks"],
      ["open", GUIDE_URL],
    ]);

    const linux = browserContext("linux");
    await act(linux.ctx, "rex", "openPr", rowOf({ pr }));
    expect(linux.calls[0].argv).toEqual(["xdg-open", "https://github.com/acme/demo/pull/12/"]);
  });

  test("reports a missing PR, a missing or unsafe address and a browser that will not start", async () => {
    const { ctx, calls } = browserContext();
    await expect(act(ctx, "rex", "openPr", rowOf())).rejects.toThrow("No PR found for selected item");
    await expect(act(ctx, "rex", "checks", rowOf({ pr: { ...pr, url: "" } }))).rejects.toThrow("PR URL not available yet");
    await expect(act(ctx, "rex", "openPr", rowOf({ pr: { ...pr, url: "file:///etc/passwd" } }))).rejects.toThrow(
      "not a web address",
    );
    await expect(act(ctx, "rex", "openPr", rowOf({ pr: { ...pr, url: "-a Calculator" } }))).rejects.toThrow(
      "not a web address",
    );
    expect(calls).toEqual([]);

    const broken = browserContext("linux", { code: 3, stdout: "", stderr: "no display\n" });
    await expect(act(broken.ctx, "rex", "openPr", rowOf({ pr }))).rejects.toThrow("Failed to open browser: no display");
    await expect(act(broken.ctx, "rex", "guide", null)).rejects.toThrow(`Guide: ${GUIDE_URL}`);
  });

  test("an unknown action fails", async () => {
    await expect(act({}, "rex", "explode", rowOf())).rejects.toThrow("Unknown action 'explode'");
  });
});
