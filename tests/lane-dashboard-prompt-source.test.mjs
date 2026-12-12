import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { capturePromptPane, loadPromptHistory } from "../scripts/lib/dashboard/prompt-history.mjs";
import { encodeRef } from "../scripts/lib/drivers/rex.mjs";

const posix = test.skipIf(process.platform === "win32");

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SUBAGENT = "33333333-3333-4333-8333-333333333333";
const AT = Date.parse("2026-03-04T05:06:00.000Z");
/** @param {number} minute */
const iso = minute => new Date(AT + minute * 60_000).toISOString();
/** @param {number} minute */
const ms = minute => AT + minute * 60_000;

const DIM = "\x1b[2m";
const PLAIN = "\x1b[0m";
const SHADE = "\x1b[48;2;55;55;55m";
const RULE = "─".repeat(72);

/** Holds the files named in argv open, as a CLI holds its conversation file. */
const AGENT = `
const fs = require("node:fs");
for (const file of process.argv.slice(1)) fs.openSync(file, "r");
process.stdout.write("ready " + process.pid + "\\n");
setInterval(() => {}, 1000);
`;
/** A launcher that holds the terminal while the agent runs below it. */
const LAUNCHER = `
const { spawn } = require("node:child_process");
const child = spawn("node", ["-e", "process.stdin.resume().on('end', () => process.exit())"], { stdio: ["pipe", "ignore", "ignore"] });
process.stdout.write("ready " + child.pid + "\\n");
setInterval(() => {}, 1000);
`;

let home;
let running = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "lane-prompt-test-"));
});

afterEach(() => {
  for (const child of running.splice(0)) child.kill();
  rmSync(join(home, ".claude"), { recursive: true, force: true });
  rmSync(join(home, ".codex"), { recursive: true, force: true });
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

/**
 * @param {string} [script]
 * @param {string[]} [files]
 * @returns {Promise<{ pid: number, told: number }>} `told` is the pid the process printed
 */
function start(script = AGENT, files = []) {
  const child = spawn("node", ["-e", script, "--", ...files], { stdio: ["ignore", "pipe", "inherit"] });
  running.push(child);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", data => resolve({ pid: child.pid, told: Number(String(data).split(" ")[1]) }));
  });
}

/** @param {string} file @param {unknown[]} records */
function jsonl(file, records) {
  const path = join(home, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map(record => `${JSON.stringify(record)}\n`).join(""));
  return path;
}

/** @param {number} pid @param {string} sessionId @param {number} [startedAt] */
function claudeSession(pid, sessionId, startedAt = Date.now()) {
  jsonl(`.claude/sessions/${pid}.json`, [{ pid, sessionId, startedAt, cwd: "/repo" }]);
}

/** @param {string} content @param {number} minute @param {object} [extra] */
const said = (content, minute, extra = {}) =>
  ({ type: "user", timestamp: iso(minute), message: { role: "user", content }, ...extra });

/** @param {string} id @param {unknown} [source] */
function rollout(id, records, source = "cli") {
  return jsonl(`.codex/sessions/2026/03/04/rollout-2026-03-04T05-06-00-${id}.jsonl`,
    [{ type: "session_meta", payload: { id, source } }, ...records]);
}

/** @param {string} message @param {number} minute */
const sent = (message, minute) => ({ type: "event_msg", timestamp: iso(minute), payload: { type: "user_message", message } });

/**
 * A context whose pane shows `screen` and whose multiplexer reports `foreground` in that pane.
 *
 * @param {{ screen: string[], foreground?: object | Error, overrides?: object }} options
 */
function harness({ screen, foreground, overrides = {} }) {
  const env = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  delete env.REX_BIN_DIR;
  delete env.TMUX;
  const real = defaultContext({ env, home }).local;
  const calls = { capture: [], exec: [] };
  const local = {
    ...real,
    async exec(argv, opts) {
      calls.exec.push(argv);
      if (argv[0] === "rex") {
        if (foreground instanceof Error) return { code: 1, stdout: "", stderr: foreground.message };
        return { code: 0, stdout: JSON.stringify({ foreground: foreground ?? null }), stderr: "" };
      }
      if (argv[0] === "tmux") return { code: 0, stdout: `${foreground.pid}\n`, stderr: "" };
      return real.exec(argv, opts);
    },
  };
  const driver = {
    async capture(session, options) {
      calls.capture.push({ session, options });
      return `${screen.join("\n")}\n`;
    },
  };
  return { calls, context: defaultContext({ env, home, local, driverFor: async () => driver, ...overrides }) };
}

/** @param {string} kind @param {object} [extra] */
const row = (kind, extra = {}) => ({
  host: "local", mux: "rex", kind,
  session: encodeRef({ v: 1, kind: "pane", host: null, sessionId: "session-1", windowId: "window-1", blockId: "block-1" }),
  ...extra,
});

/** Each entry's row on screen must be the row the prompt starts on. */
function lines(history) {
  const rows = history.preview.replace(/\x1b\[[0-9;:]*m/g, "").split("\n");
  return history.entries.map(entry => rows[entry.line]);
}

const WRAPPED = "❯ Refactor the parser so that it handles nested quotes and keeps the";
const CLAUDE_SCREEN = [
  `${DIM} Claude Code${PLAIN}`,
  "",
  `${SHADE}❯ continue${PLAIN}`,
  "",
  "⏺ Done.",
  "",
  `${SHADE}${WRAPPED}${PLAIN}`,
  `${SHADE}  original offsets intact${PLAIN}`,
  "",
  `${SHADE}  then run the tests${PLAIN}`,
  "",
  "  Read 2 files (ctrl+o to expand)",
  "⏺ Bash(cat notes)",
  "  ⎿  ❯ not a prompt",
  "",
  `${SHADE}❯ [Pasted text #1 +3 lines]${PLAIN}`,
  "  ⎿  Interrupted",
  "",
  `${SHADE}❯ continue${PLAIN}`,
  "",
  "⏺ Working",
  "",
  RULE,
  "❯ half typed draft",
  RULE,
  "  ? for shortcuts",
  "",
  "",
];
const REFACTOR = "Refactor the parser so that it handles nested quotes and keeps the original offsets intact\n\nthen run the tests";
const PASTE = "alpha\nbravo\ncharlie\ndelta";

describe("capturePromptPane", () => {
  test("keeps every physical row, blank ones included, and only style sequences", async () => {
    const { context, calls } = harness({ screen: ["", "\x1b]0;title\x07❯\x1b[1C\x1b[31mhi\x1b[0m\x1b[2J", "", "", ""] });

    expect(await capturePromptPane(context, row("claude"))).toBe("\n❯ \x1b[31mhi\x1b[0m\n\n\n\n");
    expect(calls.capture[0].options).toEqual({ lines: 8000, styled: true, physical: true });
  });

  test("still expands blank cells on the newest rows of a long, wide scrollback", async () => {
    const { context } = harness({ screen: [...Array.from({ length: 4000 }, () => "\x1b[400Cx"), "❯\x1b[1Clast"] });

    expect((await capturePromptPane(context, row("claude"))).split("\n").at(-2)).toBe("❯ last");
  });

  test("gives nothing for a row with no pane", async () => {
    const { context, calls } = harness({ screen: ["❯ hello"] });

    expect(await loadPromptHistory(context, row("claude", { session: null }))).toEqual({ preview: "", entries: [] });
    expect(calls.capture).toEqual([]);
    expect(calls.exec).toEqual([]);
  });
});

describe("prompts on screen", () => {
  test("finds Claude prompts newest first, without the draft, tool output or paste contents", async () => {
    const { context } = harness({ screen: CLAUDE_SCREEN });

    const history = await loadPromptHistory(context, row("claude"));

    expect(history.entries).toEqual([
      { line: 18, text: "continue", timestamp: null },
      { line: 15, text: "[Pasted text #1 +3 lines]", timestamp: null },
      { line: 6, text: REFACTOR, timestamp: null },
      { line: 2, text: "continue", timestamp: null },
    ]);
  });

  test("finds Codex prompts and leaves out its suggestion, footer and approval choices", async () => {
    const screen = [
      "› fix the flaky test",
      "",
      "• Ran bun test",
      "  └ › not a prompt",
      "",
      "› 1. Yes, proceed",
      "  2. No, and tell Codex what to do differently",
      "",
      "• Working (3s • esc to interrupt)",
      "",
      `\x1b[1m›\x1b[22m ${DIM}Explain this codebase${PLAIN}`,
      "",
      "  100% context left · ? for shortcuts",
    ];
    const { context } = harness({ screen });

    const history = await loadPromptHistory(context, row("codex"));

    expect(history.entries).toEqual([{ line: 0, text: "fix the flaky test", timestamp: null }]);
  });

  test("leaves out a typed Codex draft and a dim suggestion anywhere", async () => {
    const screen = ["› sent", "", "• ok", "", `› ${DIM}Summarize recent commits${PLAIN}`, "• note", "", "› unsent draft", "", "  footer"];
    const { context } = harness({ screen });

    expect((await loadPromptHistory(context, row("codex"))).entries.map(entry => entry.text)).toEqual(["sent"]);
  });

  test("reads either marker for another agent", async () => {
    const { context, calls } = harness({ screen: ["› one", "• ok", "❯ two", "⏺ ok"] });

    const history = await loadPromptHistory(context, row("pi"));

    expect(history.entries.map(entry => entry.text)).toEqual(["two", "one"]);
    expect(calls.exec).toEqual([]);
  });
});

describe("Claude timestamps", () => {
  posix("come from the conversation the pane's process has open, and no other", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, [
      said("continue", 1),
      said("Refactor the parser so that it handles nested quotes and keeps the original offsets intact\n\nthen run the tests", 2),
      { type: "user", timestamp: iso(3), message: { role: "user", content: [{ type: "tool_result", content: "continue" }] } },
      said("continue", 3, { isMeta: true }),
      said(PASTE, 4),
      said("<system-reminder>be brief</system-reminder>continue", 5),
    ]);
    jsonl(`.claude/projects/-repo/${OTHER}.jsonl`, [said("continue", 90)]);
    const { context } = harness({ screen: CLAUDE_SCREEN, foreground: { pid, name: "2.1.45", argv0: "claude" } });

    const history = await loadPromptHistory(context, row("claude"));

    expect(history.entries.map(({ text, timestamp }) => [text, timestamp])).toEqual([
      ["continue", ms(5)],
      [PASTE, ms(4)],
      [REFACTOR, ms(2)],
      ["continue", ms(1)],
    ]);
    expect(lines(history)).toEqual(["❯ continue", "❯ [Pasted text #1 +3 lines]", WRAPPED, "❯ continue"]);
  });

  posix("fall back to this session's history entries, with pastes restored", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    jsonl(".claude/history.jsonl", [
      { display: "continue", timestamp: ms(1), project: "/repo", sessionId: SESSION },
      { display: "[Pasted text #1 +3 lines]", pastedContents: { 1: { content: PASTE } }, timestamp: ms(2), sessionId: SESSION },
      { display: "continue", timestamp: ms(3), project: "/repo", sessionId: OTHER },
    ]);
    const { context } = harness({ screen: ["❯ continue", "⏺ ok", "❯ [Pasted text #1 +3 lines]", "⏺ ok"], foreground: { pid } });

    expect((await loadPromptHistory(context, row("claude"))).entries).toEqual([
      { line: 2, text: PASTE, timestamp: ms(2) },
      { line: 0, text: "continue", timestamp: ms(1) },
    ]);
  });

  posix("are found below a launcher that holds the terminal", async () => {
    const { pid, told } = await start(LAUNCHER);
    claudeSession(told, SESSION);
    jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, [said("hello", 1)]);
    const { context } = harness({ screen: ["❯ hello", "⏺ hi"], foreground: { pid, name: "bash" } });

    expect((await loadPromptHistory(context, row("claude"))).entries[0].timestamp).toBe(ms(1));
  });

  posix("strip control sequences from recorded text", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, [said("\x1b[2Jwipe\x07 the\x1b]0;x\x07 screen", 1)]);
    const { context } = harness({ screen: ["❯ wipe the screen", "⏺ ok"], foreground: { pid } });

    expect((await loadPromptHistory(context, row("claude"))).entries).toEqual([
      { line: 0, text: "wipe the screen", timestamp: ms(1) },
    ]);
  });

  const unknown = [{ line: 0, text: "hello", timestamp: null }];
  const recorded = () => jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, [said("hello", 1)]);

  posix("are unknown when the session file predates the process that now has its pid", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION, Date.now() - 3_600_000);
    recorded();
    const { context } = harness({ screen: ["❯ hello", "⏺ hi"], foreground: { pid } });

    expect((await loadPromptHistory(context, row("claude"))).entries).toEqual(unknown);
  });

  posix("are unknown when nothing ties a conversation to the pane, even if one exists for the repo", async () => {
    const { pid } = await start();
    recorded();
    jsonl(".claude/history.jsonl", [{ display: "hello", timestamp: ms(1), project: "/repo", sessionId: SESSION }]);
    const { context } = harness({ screen: ["❯ hello", "⏺ hi"], foreground: { pid } });

    expect((await loadPromptHistory(context, row("claude"))).entries).toEqual(unknown);
  });

  posix("are unknown when the pane now runs another agent, or cannot say what it runs", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    recorded();
    for (const foreground of [{ pid, name: "codex" }, new Error("rex: server not running"), null]) {
      const { context } = harness({ screen: ["❯ hello", "⏺ hi"], foreground });

      expect((await loadPromptHistory(context, row("claude"))).entries).toEqual(unknown);
    }
  });

  posix("come from the pane process tmux names", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    recorded();
    const { context } = harness({ screen: ["❯ hello", "⏺ hi"], foreground: { pid } });

    const history = await loadPromptHistory(context, row("claude", { mux: "tmux", session: "tmux:pane:%3:%3:1-2" }));

    expect(history.entries[0].timestamp).toBe(ms(1));
  });

  posix("are read on the pane's own host, without prompt text in its arguments", async () => {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    recorded();
    const asked = [];
    const hosts = [];
    const { context, calls } = harness({ screen: ["❯ hello", "⏺ hi"], foreground: { pid } });
    const onHost = {
      ...context,
      ioFor: async (host, mux) => {
        hosts.push([host, mux]);
        return { ...context.local, exec: (argv, opts) => (asked.push(argv), context.local.exec(argv, opts)) };
      },
    };
    const remote = encodeRef({ v: 1, kind: "pane", host: "box", sessionId: "session-1", windowId: "window-1", blockId: "block-1" });

    const history = await loadPromptHistory(onHost, row("claude", { host: "buildbox", session: remote }));

    expect(history.entries[0].timestamp).toBe(ms(1));
    expect(hosts).toEqual([["buildbox", "rex"]]);
    expect(calls.exec[0].join(" ")).toContain("-S box block call -s session-1 -b block-1 process");
    expect(asked[0].slice(0, 2)).toEqual(["node", "-e"]);
    expect(JSON.parse(Buffer.from(asked[0].at(-1), "base64").toString())).toEqual({ kind: "claude", pid });
  });
});

describe("prompts the pane no longer shows", () => {
  /** Only the box the user types in: no submitted prompt is left on screen. */
  const EMPTY_SCREEN = ["⏺ Done.", "", RULE, "❯ half typed draft", RULE, "  ? for shortcuts"];

  /** A pane whose Claude process has `records` as its conversation. */
  async function conversation(screen, records) {
    const { pid } = await start();
    claudeSession(pid, SESSION);
    jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, records);
    return harness({ screen, foreground: { pid, name: "claude" } });
  }

  /** @param {{ context: object }} pane */
  const entriesOf = async pane => (await loadPromptHistory(pane.context, row("claude"))).entries;

  posix("are all listed, newest first and with no line, repeats included", async () => {
    const pane = await conversation(EMPTY_SCREEN, [said("continue", 1), said("write the docs", 2), said("continue", 3)]);

    expect(await entriesOf(pane)).toEqual([
      { line: null, text: "continue", timestamp: ms(3) },
      { line: null, text: "write the docs", timestamp: ms(2) },
      { line: null, text: "continue", timestamp: ms(1) },
    ]);
  });

  posix("sit around the rows the pane does show, which keep their own lines", async () => {
    const pane = await conversation(["❯ write the docs", "⏺ ok"], [
      said("continue", 1), said("write the docs", 2), said("continue", 3),
    ]);

    expect(await entriesOf(pane)).toEqual([
      { line: null, text: "continue", timestamp: ms(3) },
      { line: 0, text: "write the docs", timestamp: ms(2) },
      { line: null, text: "continue", timestamp: ms(1) },
    ]);
  });

  posix("leave the newest of two repeats on its row when a row below has no record", async () => {
    const pane = await conversation(["❯ continue", "⏺ ok", "❯ not in the record", "⏺ ok"], [
      said("continue", 1), said("continue", 2),
    ]);

    expect(await entriesOf(pane)).toEqual([
      { line: 2, text: "not in the record", timestamp: null },
      { line: 0, text: "continue", timestamp: ms(2) },
      { line: null, text: "continue", timestamp: ms(1) },
    ]);
  });

  posix("are listed as older than a row with no record in the same stretch", async () => {
    const pane = await conversation(["❯ from an earlier run", "⏺ ok", "❯ continue", "⏺ ok"], [
      said("cleared long ago", 1), said("continue", 2),
    ]);

    expect(await entriesOf(pane)).toEqual([
      { line: 2, text: "continue", timestamp: ms(2) },
      { line: 0, text: "from an earlier run", timestamp: null },
      { line: null, text: "cleared long ago", timestamp: ms(1) },
    ]);
  });

  posix("do not take the row of an older prompt they merely start like", async () => {
    const short = "Review the diff for bugs and fix them";
    const longer = `${short} all, then push`;
    const pane = await conversation([`❯ ${short}`, "⏺ ok"], [said(short, 1), said(longer, 2)]);

    expect(await entriesOf(pane)).toEqual([
      { line: null, text: longer, timestamp: ms(2) },
      { line: 0, text: short, timestamp: ms(1) },
    ]);
  });

  posix("are sanitized and cut to length like the ones on screen", async () => {
    const pane = await conversation(EMPTY_SCREEN, [
      said(`\x1b[2Jwipe\x07 \u202ethe\x1b]0;x\x07 screen`, 1),
      said("x".repeat(30_000), 2),
      said("\x1b[2J", 3),
    ]);

    expect(await entriesOf(pane)).toEqual([
      { line: null, text: "x".repeat(20_000), timestamp: ms(2) },
      { line: null, text: "wipe the screen", timestamp: ms(1) },
    ]);
  });

  posix("come only from the Claude session of the pane's own process", async () => {
    const { pid } = await start();
    const { pid: neighbor } = await start();
    claudeSession(pid, SESSION);
    claudeSession(neighbor, OTHER);
    jsonl(".claude/history.jsonl", [
      { display: "mine", timestamp: ms(1), project: "/repo", sessionId: SESSION },
      { display: "theirs", timestamp: ms(2), project: "/repo", sessionId: OTHER },
    ]);
    const pane = harness({ screen: EMPTY_SCREEN, foreground: { pid } });

    expect(await entriesOf(pane)).toEqual([{ line: null, text: "mine", timestamp: ms(1) }]);
  });

  posix("come only from the Codex thread of the pane's own process", async () => {
    const own = rollout(SESSION, [sent("mine", 1)]);
    const theirs = rollout(OTHER, [sent("theirs", 2)]);
    const { pid } = await start(AGENT, [own]);
    await start(AGENT, [theirs]);
    const { context } = harness({ screen: ["• Done."], foreground: { pid, name: "codex" } });

    expect((await loadPromptHistory(context, row("codex"))).entries).toEqual([
      { line: null, text: "mine", timestamp: ms(1) },
    ]);
  });

  posix("are left out, and the screen kept, when the record cannot be read", async () => {
    const { pid } = await start();
    const failures = [
      async () => ({ code: 1, stdout: "", stderr: "node: not found" }),
      async () => {
        throw new Error("timed out");
      },
    ];
    for (const fail of failures) {
      for (const [screen, entries] of [
        [EMPTY_SCREEN, []],
        [["❯ hello", "⏺ hi"], [{ line: 0, text: "hello", timestamp: null }]],
      ]) {
        const { context } = harness({ screen, foreground: { pid } });
        const broken = {
          ...context,
          local: { ...context.local, exec: (argv, opts) => (argv[0] === "node" ? fail() : context.local.exec(argv, opts)) },
        };

        expect(await loadPromptHistory(broken, row("claude"))).toEqual({ preview: `${screen.join("\n")}\n`, entries });
      }
    }
  });
});

describe("Codex timestamps", () => {
  const screen = ["› 1. add tests", "  2. update the docs", "", "• ok", "", "› ship it", "", "• ok", "", "› ", "", "  footer"];

  posix("come from the rollout the pane's process holds open, not a subagent's or a newer one", async () => {
    const own = rollout(SESSION, [sent("1. add tests\n2. update the docs", 1), sent("ship it", 2)]);
    const helper = rollout(SUBAGENT, [sent("ship it", 80)], { subagent: "review" });
    rollout(OTHER, [sent("ship it", 90)]);
    const { pid } = await start(AGENT, [own, helper]);
    const { context } = harness({ screen, foreground: { pid, name: "codex" } });

    expect((await loadPromptHistory(context, row("codex"))).entries).toEqual([
      { line: 5, text: "ship it", timestamp: ms(2) },
      { line: 0, text: "1. add tests\n2. update the docs", timestamp: ms(1) },
    ]);
  });

  posix("fall back to the history of the thread whose writer lock is held", async () => {
    const lock = jsonl(`.codex/thread-writer-locks/${SESSION}.lock`, []);
    jsonl(".codex/history.jsonl", [
      { session_id: SESSION, ts: ms(2) / 1000, text: "ship it" },
      { session_id: OTHER, ts: ms(9) / 1000, text: "ship it" },
    ]);
    const { pid } = await start(AGENT, [lock]);
    const { context } = harness({ screen, foreground: { pid } });

    // With no record of it, the numbered list reads as a menu and is left out.
    expect((await loadPromptHistory(context, row("codex"))).entries).toEqual([
      { line: 5, text: "ship it", timestamp: ms(2) },
    ]);
  });

  posix("read the rollout a writer lock names when only the lock is held", async () => {
    const lock = jsonl(`.codex/thread-writer-locks/${SESSION}.lock`, []);
    rollout(SESSION, [sent("ship it", 3)]);
    rollout(OTHER, [sent("ship it", 90)]);
    const { pid } = await start(AGENT, [lock]);
    const { context } = harness({ screen, foreground: { pid } });

    expect((await loadPromptHistory(context, row("codex"))).entries).toEqual([
      { line: 5, text: "ship it", timestamp: ms(3) },
    ]);
  });

  posix("are unknown when the process holds two user threads", async () => {
    const files = [rollout(SESSION, [sent("ship it", 1)]), rollout(OTHER, [sent("ship it", 2)])];
    const { pid } = await start(AGENT, files);
    const { context } = harness({ screen, foreground: { pid } });

    expect((await loadPromptHistory(context, row("codex"))).entries).toEqual([
      { line: 5, text: "ship it", timestamp: null },
    ]);
  });
});
