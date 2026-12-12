/**
 * What the prompt history helper counts as a prompt the user sent. The dashboard shows these with
 * no scrollback to check them against. Every record here is made up and lives in a temporary home.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { PROMPT_HELPER_SCRIPT } from "../scripts/lib/dashboard/prompt-history-helper.mjs";

const posix = test.skipIf(process.platform === "win32");

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const INTERNAL = "33333333-3333-4333-8333-333333333333";
const AT = "2026-03-04T05:06:00.000Z";

let home;
let running = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lane-prompt-helper-test-"));
});

afterEach(() => {
  for (const child of running.splice(0)) child.kill();
  rmSync(home, { recursive: true, force: true });
});

/** An idle process that holds `files` open, as a CLI holds its conversation. @returns {Promise<number>} */
function agent(files = []) {
  const script = `for (const file of process.argv.slice(1)) require("node:fs").openSync(file, "r");
    process.stdout.write("ready"); setInterval(() => {}, 1000);`;
  const child = spawn("node", ["-e", script, "--", ...files], { stdio: ["ignore", "pipe", "inherit"] });
  running.push(child);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve(child.pid));
  });
}

/** @param {"claude" | "codex"} kind @param {number} pid @returns {string[]} */
function prompts(kind, pid) {
  const request = Buffer.from(JSON.stringify({ kind, pid })).toString("base64");
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const res = spawnSync("node", ["-e", PROMPT_HELPER_SCRIPT, "--", request], { env, encoding: "utf8" });
  return JSON.parse(res.stdout).events.map(event => event.text);
}

/** @param {string} file @param {unknown[]} records */
function jsonl(file, records) {
  const path = join(home, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map(record => `${JSON.stringify(record)}\n`).join(""));
  return path;
}

/** A live process whose own session file names `SESSION`. */
async function claudeAgent() {
  const pid = await agent();
  jsonl(`.claude/sessions/${pid}.json`, [{ pid, sessionId: SESSION, startedAt: Date.now() }]);
  return pid;
}

const transcript = records => jsonl(`.claude/projects/-repo/${SESSION}.jsonl`, records);
const history = records => jsonl(".claude/history.jsonl", records);

const said = (content, extra = {}) => ({ type: "user", timestamp: AT, message: { role: "user", content }, ...extra });
const queued = (prompt, attachment = {}, extra = {}) =>
  ({ type: "attachment", timestamp: AT, attachment: { type: "queued_command", commandMode: "prompt", prompt, ...attachment }, ...extra });
const text = value => ({ type: "text", text: value });

describe("Claude prompts", () => {
  posix("are what a person sent, however they sent it", async () => {
    const pid = await claudeAgent();
    transcript([
      said("from a record with no provenance"),
      said("typed", { promptSource: "typed", origin: { kind: "human" } }),
      said("sent while busy", { promptSource: "queued" }),
      said("accepted suggestion", { promptSource: "suggestion_accepted" }),
      said("sent from another device", { promptSource: "sdk", origin: { kind: "human" } }),
      said("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>12</command-args>"),
      said("<bash-input>ls</bash-input>"),
      said([text("<ide_opened_file>a.js is open</ide_opened_file>"), text("explain this"), { type: "image" }]),
      said("<ide_selection>const a = 1</ide_selection>\nrename it"),
      said("why does <command-name>/x</command-name> show up?"),
      said("<div> does not close"),
      queued("queued mid-turn", { origin: { kind: "human" } }),
      queued([text("queued with blocks")]),
    ]);

    expect(prompts("claude", pid)).toEqual([
      "from a record with no provenance",
      "typed",
      "sent while busy",
      "accepted suggestion",
      "sent from another device",
      "/review 12",
      "! ls",
      "explain this",
      "rename it",
      "why does <command-name>/x</command-name> show up?",
      "<div> does not close",
      "queued mid-turn",
      "queued with blocks",
    ]);
  });

  posix("leave out what the harness, a tool or another agent wrote", async () => {
    const pid = await claudeAgent();
    const wrapped = [
      "<system-reminder>be brief</system-reminder>",
      "<ide_opened_file>a.js is open</ide_opened_file>",
      "<local-command-stdout>ok</local-command-stdout>",
      "<local-command-caveat>Caveat</local-command-caveat>",
      "<bash-stdout>ok</bash-stdout>",
      "<bash-stderr>no</bash-stderr>",
      "<bash-exit-code>1</bash-exit-code>",
      "<task-notification>\n<result><command-name>/quoted</command-name></result>\n</task-notification>",
      '<teammate-message teammate_id="lead">do it</teammate-message>',
      "<agent-message>done</agent-message>",
      "<cross-session-message>hi</cross-session-message>",
      "<system-note>noted</system-note>",
      "<tick>05:06</tick>",
      "<wake>now</wake>",
      "<relay>passed on</relay>",
      "[Request interrupted by user]",
    ];
    transcript([
      said("kept"),
      ...wrapped.map(content => said(content)),
      said([{ type: "tool_result", content: "output" }, text("beside a tool result")]),
      said("meta", { isMeta: true }),
      said("subagent", { isSidechain: true }),
      said("summary", { isCompactSummary: true }),
      said("transcript only", { isVisibleInTranscriptOnly: true }),
      said("system", { promptSource: "system" }),
      said("program", { promptSource: "sdk" }),
      ...["task-notification", "peer", "channel", "coordinator", "auto-continuation", "plugin"]
        .map(kind => said(`from ${kind}`, { origin: { kind } })),
      queued("meta queued", { isMeta: true }),
      queued("meta queued record", {}, { isMeta: true }),
      queued("subagent queued", {}, { isSidechain: true }),
      queued("channel queued", { origin: { kind: "channel" } }),
      queued("system queued", {}, { promptSource: "system" }),
      queued("task queued", { commandMode: "task-notification" }),
      { type: "assistant", timestamp: AT, message: { role: "assistant", content: [text("reply")] } },
    ]);

    expect(prompts("claude", pid)).toEqual(["kept"]);
  });

  posix("come from the pane's own conversation, not a subagent's or another session's", async () => {
    const pid = await claudeAgent();
    transcript([said("own")]);
    jsonl(`.claude/projects/-repo/${SESSION}/subagents/agent-a1.jsonl`, [said("subagent's")]);
    jsonl(`.claude/projects/-repo/${OTHER}.jsonl`, [said("another session's")]);

    expect(prompts("claude", pid)).toEqual(["own"]);
  });

  posix("fall back to this session's history when the transcript holds no prompt of a person's", async () => {
    const pid = await claudeAgent();
    transcript([said("meta", { isMeta: true })]);
    history([
      { display: "from history", timestamp: 1, sessionId: SESSION },
      { display: "another session's", timestamp: 2, sessionId: OTHER },
    ]);

    expect(prompts("claude", pid)).toEqual(["from history"]);
  });

  posix("are none for a session a program drives", async () => {
    const pid = await claudeAgent();
    transcript([said("program", { promptSource: "sdk" })]);

    expect(prompts("claude", pid)).toEqual([]);
  });
});

/** @param {string} id @param {object} meta @param {string[]} messages */
const rollout = (id, meta, messages) => jsonl(`.codex/sessions/2026/03/04/rollout-2026-03-04T05-06-00-${id}.jsonl`, [
  { type: "session_meta", payload: { id, source: "cli", ...meta } },
  { type: "response_item", payload: { type: "message", role: "user", content: [text("<environment_context />")] } },
  { type: "event_msg", payload: { type: "agent_message", message: "reply" } },
  ...messages.map(message => ({ type: "event_msg", timestamp: AT, payload: { type: "user_message", message } })),
]);
const lock = id => jsonl(`.codex/thread-writer-locks/${id}.lock`, []);
const codexHistory = records => jsonl(".codex/history.jsonl", records);

/** Threads nobody types into. */
const OWN_THREADS = [
  ["a spawned subagent", { source: { subagent: { thread_spawn: { depth: 1 } } } }],
  ["a review subagent", { thread_source: "subagent" }],
  ["memory consolidation", { source: { internal: "memory_consolidation" } }],
  ["a guardian review", { thread_source: "guardian_review" }],
];

describe("Codex prompts", () => {
  posix("are the user's messages in the thread the user talks to", async () => {
    const files = [rollout(SESSION, { thread_source: "user" }, ["typed"])];
    for (const [index, [, meta]] of OWN_THREADS.entries()) {
      files.push(rollout(`4444444${index}-4444-4444-8444-444444444444`, meta, ["not typed"]));
    }
    const pid = await agent(files);

    expect(prompts("codex", pid)).toEqual(["typed"]);
  });

  for (const [name, meta] of OWN_THREADS) {
    posix(`are none when only ${name} is open`, async () => {
      const pid = await agent([rollout(INTERNAL, meta, ["not typed"]), lock(INTERNAL)]);

      expect(prompts("codex", pid)).toEqual([]);
    });
  }

  posix("are none when the open rollout does not say what thread it is", async () => {
    const file = jsonl(`.codex/sessions/2026/03/04/rollout-2026-03-04T05-06-00-${SESSION}.jsonl`,
      [{ type: "event_msg", payload: { type: "user_message", message: "unvouched" } }]);
    const pid = await agent([file]);

    expect(prompts("codex", pid)).toEqual([]);
  });

  posix("fall back to this thread's history when its rollout holds no prompt", async () => {
    const pid = await agent([rollout(SESSION, {}, [])]);
    codexHistory([
      { session_id: SESSION, ts: 1, text: "from history" },
      { session_id: OTHER, ts: 2, text: "another thread's" },
    ]);

    expect(prompts("codex", pid)).toEqual(["from history"]);
  });
});
