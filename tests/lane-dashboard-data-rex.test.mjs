import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  covers, currentRexSession, knownKind, locateBlocks, probeAgents, rexCall, rexTarget,
} from "../scripts/lib/dashboard/data-rex.mjs";
import { decodeRef, encodeRef } from "../scripts/lib/drivers/rex.mjs";

const NOW = Date.parse("2026-06-03T00:00:00.000Z");
const TERMINAL = "com.superlogical.terminal";

function block(blockId, extra = {}) {
  return { blockId, sessionId: "s1", windowId: "w1", order: 0, terminal: true, ...extra };
}

/** Answers `block call` from `{ blockId: { process, program_status, title } }`; an Error value is thrown. */
function blockCalls(replies, { qualifiedOnly = false } = {}) {
  const calls = [];
  const call = async (args) => {
    calls.push(args.join(" "));
    const [, , , , , blockId, name] = args;
    if (qualifiedOnly && !name.startsWith(`${TERMINAL}.`)) throw new Error(`block has no method "${name}"`);
    const reply = replies[blockId][name.replace(`${TERMINAL}.`, "")];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { call, calls };
}

function running(name, cwd = "/work") {
  return { last_exit: null, foreground: { pid: 7, name, argv0: name, cwd } };
}

test("lists placed blocks in session, window and layout order", async () => {
  const views = {
    s1: {
      windows: [
        { window_id: "w1", layers: [{ blocks: [{ block_id: "b1", creator_name: TERMINAL }, { block_id: "b2", creator_name: "com.example.notes" }] }] },
        { window_id: "w2", block_ids: ["b3"] },
      ],
    },
    s2: { windows: [{ window_id: "w3", layers: [{ blocks: [{ block_id: "b4", creator_name: TERMINAL }] }, { blocks: ["b5"] }] }] },
    gone: new Error("has no session"),
  };
  const call = async (args) => {
    if (args[0] === "ls") return { sessions: [{ session_id: "s1" }, { session_id: "gone" }, { session_id: "s2" }, { label: "no id" }] };
    if (views[args[2]] instanceof Error) throw views[args[2]];
    return views[args[2]];
  };

  expect(await locateBlocks(call)).toEqual([
    { blockId: "b1", sessionId: "s1", windowId: "w1", order: 0, terminal: true },
    { blockId: "b2", sessionId: "s1", windowId: "w1", order: 0, terminal: false },
    { blockId: "b3", sessionId: "s1", windowId: "w2", order: 1, terminal: true },
    { blockId: "b4", sessionId: "s2", windowId: "w3", order: 2, terminal: true },
    { blockId: "b5", sessionId: "s2", windowId: "w3", order: 2, terminal: true },
  ]);
  await expect(locateBlocks(async () => { throw new Error("no server"); })).rejects.toThrow("no server");
});

test("keeps blocks that run an agent and skips shells, plain programs and unreadable blocks", async () => {
  const { call, calls } = blockCalls({
    agent: {
      process: running("claude.exe", "/work/app"),
      program_status: { records: [{ state: "blocked", app: "claude-code", updated_at: "2026-06-02T23:59:30.000Z" }] },
      title: { title: "Needs approval" },
    },
    quiet: { process: running("codex"), program_status: { records: [] }, title: new Error("no title") },
    custom: {
      process: running("my-agent"),
      program_status: { records: [{ state: "working", app: "my-agent", updated_at: "2026-06-02T23:59:00.000Z" }] },
      title: {},
    },
    shell: { process: running("zsh") },
    editor: { process: running("vim"), program_status: { records: [] }, title: { title: "notes.md" } },
    exited: { process: { last_exit: { code: 0 }, foreground: null } },
    broken: { process: new Error("connection refused") },
  });
  const blocks = ["agent", "quiet", "custom", "shell", "editor", "exited", "broken"].map((id) => block(id));

  const agents = await probeAgents(call, "box", [...blocks, block("notes", { terminal: false })], NOW);

  expect(agents.map((agent) => [agent.blockId, agent.kind, agent.seen.state, agent.seen.title, agent.cwd])).toEqual([
    ["agent", "claude", "blocked", "Needs approval", "/work/app"],
    ["quiet", "codex", "unknown", undefined, "/work"],
    ["custom", "my-agent", "working", undefined, "/work"],
  ]);
  expect(agents[0].seen).toMatchObject({ changedAt: "2026-06-02T23:59:30.000Z", now: "2026-06-03T00:00:00.000Z" });
  expect(decodeRef(agents[0].session)).toEqual({
    v: 1, kind: "pane", host: "box", sessionId: "s1", windowId: "w1", blockId: "agent",
  });
  // A shell costs one call, and a block Rex did not create costs none.
  expect(calls.filter((line) => line.includes("-b shell "))).toHaveLength(1);
  expect(calls.filter((line) => line.includes("-b notes "))).toEqual([]);
});

test("falls back to qualified method names on an older Rex server", async () => {
  const { call, calls } = blockCalls({
    one: { process: running("claude"), program_status: { records: [{ state: "working" }] }, title: { title: "One" } },
    two: { process: running("claude"), program_status: { records: [{ state: "done" }] }, title: { title: "Two" } },
  }, { qualifiedOnly: true });

  const agents = await probeAgents(call, null, [block("one"), block("two")], NOW);

  expect(agents.map((agent) => [agent.seen.title, agent.seen.state])).toEqual([["One", "working"], ["Two", "done"]]);
  // Once the server refuses a short name, no later call tries one.
  expect(calls.filter((line) => / (program_status|title)$/.test(line))).toEqual([]);
});

test("tells which blocks a lane's reference covers", () => {
  const window = encodeRef({ v: 1, kind: "window", host: "box", sessionId: "s1", windowId: "w1", blockId: "b1", blockIds: ["b1", "b2"] });
  const session = encodeRef({ v: 1, kind: "session", host: null, sessionId: "s2", windowId: "w9", blockId: "b9" });
  expect(rexTarget(window)).toEqual({
    host: "box", sessionId: "s1", windowId: "w1", blockId: "b1", blockIds: ["b1", "b2"], whole: false,
  });
  expect(rexTarget("tmux:window:@1:%1:7")).toBeNull();

  expect(covers(rexTarget(window), block("b2"))).toBe(true);
  expect(covers(rexTarget(window), block("b7", { windowId: "w1" }))).toBe(true);
  expect(covers(rexTarget(window), block("b7", { windowId: "w2" }))).toBe(false);
  expect(covers(rexTarget(window), block("b1", { sessionId: "s2" }))).toBe(false);
  expect(covers(rexTarget(session), block("b7", { sessionId: "s2", windowId: "w4" }))).toBe(true);
});

test("names the agent CLI behind a program, app or configured agent name", () => {
  expect(knownKind(["node", "claude-code"])).toBe("claude");
  expect(knownKind(["/opt/bin/Codex.exe"])).toBe("codex");
  expect(knownKind([undefined, "claude-fable-med"])).toBe("claude");
  expect(knownKind(["pipenv", "vim", ""])).toBeNull();
});

test("runs the Rex CLI for one host and finds the session it runs in", async () => {
  const ran = [];
  const context = {
    env: { REX_BIN_DIR: "/opt/rex/bin", REX_BLOCK: "b1" },
    local: {
      async exec(argv, opts) {
        ran.push([argv, opts]);
        if (argv.includes("fail")) return { code: 1, stdout: "", stderr: "no such host\n" };
        return { code: 0, stdout: JSON.stringify({ location: { session_id: "s1" } }), stderr: "" };
      },
    },
  };

  expect(await rexCall(context, "box")(["ls", "--json"])).toEqual({ location: { session_id: "s1" } });
  expect(ran[0]).toEqual([[join("/opt/rex/bin", "rex"), "--autostart=false", "-S", "box", "ls", "--json"], { timeoutMs: 8000 }]);
  await expect(rexCall(context, null)(["fail"])).rejects.toThrow("no such host");

  expect(await currentRexSession(context)).toBe("s1");
  ran.length = 0;
  expect(await currentRexSession({ ...context, env: {} })).toBeNull();
  expect(ran).toEqual([]);
});
