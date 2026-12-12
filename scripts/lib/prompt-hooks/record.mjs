// lane-prompt-hook v1
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const MAX_INPUT = 2 * 1024 * 1024;
const hash = value => createHash("sha256").update(value).digest("hex");

function location(env) {
  if (env.HERDR_PANE_ID) return ["herdr", env.HERDR_PANE_ID];
  if (env.TUIOS_PANE_ID) return ["tuios", env.TUIOS_PANE_ID];
  if (env.TMUX_PANE) return ["tmux", env.TMUX_PANE];
  if (env.REX_BLOCK) return ["rex", env.REX_BLOCK];
  return null;
}

// Hook commands may have an intermediate shell or a launcher between them and the agent.
function ancestors() {
  const win = process.platform === "win32";
  const [program, args] = win
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name | ForEach-Object { Write-Output ($_.ProcessId.ToString() + ' ' + $_.ParentProcessId + ' ' + $_.Name) }"]]
    : ["ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "comm="]];
  const result = spawnSync(program, args, { encoding: "utf8", timeout: win ? 2500 : 750, windowsHide: true });
  const parents = new Map();
  for (const line of (result.stdout || "").split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (match) parents.set(Number(match[1]), { parent: Number(match[2]), name: match[3].split("/").pop() });
  }
  const ids = [];
  let owner = null;
  for (let pid = process.ppid; pid > 1 && ids.length < 16 && !ids.includes(pid); pid = parents.get(pid)?.parent) {
    ids.push(pid);
    const name = parents.get(pid)?.name;
    if (!owner && name && !/^(?:sh|bash|dash|zsh|fish|cmd|pwsh|powershell)(?:\.exe)?$/i.test(name)) owner = pid;
  }
  return { pids: ids, owner };
}

function remember(kind, pane, input) {
  if (input.parent_session_id || input.agent_id || input.isMeta || input.isSidechain) return;
  if (kind === "claude" && input.workspaceRoot) return;
  if (kind === "agy" && input.invocationNum > 0) return;
  const prompt = input.prompt ?? input.lastUserInput ?? input.userPrompt ?? input.user_prompt ?? input.message;
  if (typeof prompt !== "string") return;
  const text = stripVTControlCharacters(prompt).trim().slice(0, 20000);
  if (!text) return;
  const session = input.session_id ?? input.sessionId ?? input.conversationId ?? input.conversation_id;
  const thread = typeof session === "string" && session ? hash(session) : null;
  // Muse passes HOME but strips USERPROFILE from Windows hooks.
  const home = kind === "muse" && process.env.HOME || homedir();
  const root = join(home, ".local", "state", "lane", "prompt-hooks");
  mkdirSync(root, { mode: 0o700, recursive: true });
  const dir = lstatSync(root);
  if (!dir.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077))) return;

  const now = Date.now();
  const id = hash(JSON.stringify([kind, ...pane]));
  const { pids, owner } = ancestors();
  const file = join(root, id + ".json");
  const lock = file + ".lock";
  if (existsSync(lock) && lstatSync(lock).mtimeMs < now - 10000) unlinkSync(lock);
  writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
  const temp = file + "." + randomUUID();
  try {
    let events = [];
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_INPUT) return;
      const prev = JSON.parse(readFileSync(file, "utf8"));
      if (prev.thread === thread && (thread || (owner && owner === prev.owner))) {
        events = prev.events.filter(event => event.timestamp > now - WEEK).slice(-499);
      }
    }
    // Antigravity calls PreInvocation again for model calls within the same turn.
    if (kind === "claude" && input.workspaceRoot) return;
  if (kind === "agy" && input.invocationNum == null && events.at(-1)?.text === text) return;
    events.push({ text, timestamp: now });
    let bytes = 0;
    for (let i = events.length - 1; i >= 0; i--) {
      bytes += Buffer.byteLength(JSON.stringify(events[i])) + 1;
      if (bytes > MAX_INPUT - 4096) {
        events = events.slice(i + 1);
        break;
      }
    }
    writeFileSync(temp, JSON.stringify({ thread, pids, owner, events }), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
    unlinkSync(lock);
  }
  for (const name of readdirSync(root)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const old = join(root, name);
    if (lstatSync(old).mtimeMs < now - WEEK) unlinkSync(old);
  }
}

async function run() {
  const kind = process.argv[2];
  const pane = location(process.env);
  if (!pane || !kind || !/^[a-z][a-z0-9-]*$/.test(kind) || !existsSync(join(dirname(fileURLToPath(import.meta.url)), kind + ".enabled"))) return;
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT) return;
    chunks.push(chunk);
  }
  remember(kind, pane, JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

// Hook failure must never block a submission or put prompt text on the terminal.
run().catch(() => {}).finally(() => {
  if (process.argv[2] !== "kiro-cli") process.stdout.write("{}\n");
});
