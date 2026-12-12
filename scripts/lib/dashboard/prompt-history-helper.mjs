/**
 * The program prompt history runs on the agent's host. It finds the conversation that the pane's
 * own process has open and prints that conversation's user prompts, and nothing else.
 *
 * `helper` is sent as source text and runs under `node -e`, so it must stay self-contained
 * CommonJS: no imports and no references to anything outside its own body.
 */
function helper() {
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");

  const HISTORY_BYTES = 4 * 1024 * 1024;
  const TRANSCRIPT_BYTES = 32 * 1024 * 1024;
  const META_BYTES = 1024 * 1024;
  const MAX_PROCESSES = 200;
  const MAX_EVENTS = 500;
  const MAX_TEXT = 20_000;
  const MAX_REPLY = 2 * 1024 * 1024;
  // A session file older than the process that now has its pid was left by an earlier process.
  const START_SLACK_MS = 10_000;
  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const SESSION_ID = new RegExp(`^${UUID}$`, "i");
  const ROLLOUT = new RegExp(`^(.*)[\\\\/]sessions[\\\\/]\\d{4}[\\\\/]\\d\\d[\\\\/]\\d\\d[\\\\/]rollout-[^\\\\/]*-(${UUID})\\.jsonl$`, "i");
  const WRITER_LOCK = new RegExp(`^(.*)[\\\\/]thread-writer-locks[\\\\/](${UUID})(?:\\.lock)?$`, "i");

  /** @param {string} command @param {string[]} args */
  function output(command, args) {
    const res = spawnSync(command, args, { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    return res.error ? "" : res.stdout || "";
  }

  /**
   * The process and its descendants, nearest first: a launcher script or a Node shim may be what
   * holds the terminal, with the agent below it.
   * @param {number} root
   */
  function family(root) {
    const started = new Map();
    const children = new Map();
    for (const line of output("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "etime="]).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(line);
      if (!match) continue;
      const [, pid, parent, days = 0, hours = 0, minutes, seconds] = match;
      const elapsed = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
      started.set(Number(pid), Date.now() - elapsed * 1000);
      if (!children.has(Number(parent))) children.set(Number(parent), []);
      children.get(Number(parent)).push(Number(pid));
    }
    const levels = [];
    let level = [root];
    let count = 0;
    while (level.length && count < MAX_PROCESSES) {
      count += level.length;
      levels.push(level.map(pid => ({ pid, startMs: started.get(pid) ?? null })));
      level = level.flatMap(pid => children.get(pid) ?? []);
    }
    return levels;
  }

  /** @param {string} file @param {number} start @param {number} length */
  function slice(file, start, length) {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      return buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, length, start));
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * The JSON lines in the last `limit` bytes of a file.
   * @param {string} file
   * @param {number} limit
   * @returns {any[]}
   */
  function records(file, limit) {
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      return [];
    }
    const start = Math.max(0, size - limit);
    const lines = slice(file, start, size - start).split("\n");
    if (start > 0) lines.shift();
    const parsed = [];
    for (const line of lines) {
      try {
        const value = JSON.parse(line);
        if (value && typeof value === "object") parsed.push(value);
      } catch {}
    }
    return parsed;
  }

  /** @param {unknown} value */
  function time(value) {
    const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
  }

  /** What the user typed, from a Claude user record that may wrap a command or carry harness notes. */
  function typed(/** @type {string} */ raw) {
    const text = raw.replace(/<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>/g, "").trim();
    const injected = /^(?:<(?:local-command-[a-z]+|bash-std[a-z]+|bash-exit-code|task-notification|teammate-message|agent-message|cross-session-message|system-note|tick|wake|relay)(?=[\s>])|\[Request interrupted)/;
    if (injected.test(text)) return "";
    const command = /^<command-(?:name|message|args)>/.test(text) && /<command-name>([^<]*)<\/command-name>/.exec(text);
    if (command) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
      return `${command[1].trim()} ${args ? args[1].trim() : ""}`.trim();
    }
    const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
    return shell ? `! ${shell[1]}` : text;
  }

  /** @param {unknown} content */
  function claudeText(content) {
    if (typeof content === "string") return typed(content);
    if (!Array.isArray(content) || content.some(block => block?.type === "tool_result")) return "";
    return content.filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => typed(block.text)).filter(Boolean).join("\n");
  }

  function fromPerson(/** @type {any} */ { origin, promptSource }) {
    if (promptSource === "system") return false;
    return origin?.kind ? origin.kind === "human" : promptSource !== "sdk";
  }

  /** @param {any} record */
  function claudeEvent(record) {
    if (record.isMeta || record.isSidechain) return null;
    const { attachment } = record;
    const queued = record.type === "attachment" && attachment?.type === "queued_command"
      && (attachment.commandMode ?? "prompt") === "prompt" && !attachment.isMeta;
    const sent = record.type === "user" && !record.isCompactSummary && !record.isVisibleInTranscriptOnly;
    if (!queued && !sent) return null;
    if (!fromPerson(record) || (queued && !fromPerson(attachment))) return null;
    const text = claudeText(queued ? attachment.prompt : record.message?.content);
    return { text, timestamp: time(record.timestamp) };
  }

  /** A `history.jsonl` entry keeps a long paste as a placeholder, with the paste beside it. */
  function unpasted(/** @type {any} */ record) {
    return record.display.replace(/\[Pasted text #(\d+)[^\]]*\]/g, (/** @type {string} */ whole, /** @type {string} */ id) => {
      const content = record.pastedContents?.[id]?.content;
      return typeof content === "string" ? content : whole;
    });
  }

  /** @param {ReturnType<typeof family>} levels */
  function claude(levels) {
    const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const sessionOf = (/** @type {{ pid: number, startMs: number | null }} */ { pid, startMs }) => {
      let data;
      try {
        data = JSON.parse(slice(path.join(home, "sessions", `${pid}.json`), 0, 64 * 1024));
      } catch {
        return [];
      }
      const stale = startMs !== null && typeof data?.startedAt === "number" && data.startedAt < startMs - START_SLACK_MS;
      const ours = data?.pid === undefined || data.pid === pid;
      return ours && !stale && SESSION_ID.test(data?.sessionId) ? [data.sessionId] : [];
    };
    let id = null;
    for (const level of levels) {
      const found = level.flatMap(sessionOf);
      if (!found.length) continue;
      if (found.length === 1) id = found[0];
      break;
    }
    if (!id) return [];

    let projects = [];
    try {
      projects = fs.readdirSync(path.join(home, "projects"));
    } catch {}
    for (const project of projects) {
      const file = path.join(home, "projects", project, `${id}.jsonl`);
      if (!fs.existsSync(file)) continue;
      const events = records(file, TRANSCRIPT_BYTES).map(claudeEvent).filter(event => event?.text);
      if (events.length) return events;
      break;
    }
    return records(path.join(home, "history.jsonl"), HISTORY_BYTES)
      .filter(record => record.sessionId === id && typeof record.display === "string")
      .map(record => ({ text: unpasted(record), timestamp: time(record.timestamp) }));
  }

  /** @param {number[]} pids @returns {Map<number, string[]>} */
  function openFiles(pids) {
    const open = new Map(pids.map(pid => [pid, /** @type {string[]} */ ([])]));
    if (fs.existsSync("/proc/self/fd")) {
      for (const pid of pids) {
        try {
          for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
            try {
              open.get(pid)?.push(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
            } catch {}
          }
        } catch {}
      }
      return open;
    }
    let pid = 0;
    for (const line of output("lsof", ["-nP", "-a", "-p", pids.join(","), "-Fpn"]).split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) open.get(pid)?.push(line.slice(1));
    }
    return open;
  }

  function isUsersThread(/** @type {string} */ file) {
    try {
      const { type, payload } = JSON.parse(slice(file, 0, META_BYTES).split("\n", 1)[0]);
      return type === "session_meta" && (payload.thread_source ?? "user") === "user"
        && !payload.source?.subagent && !payload.source?.internal;
    } catch {
      return false;
    }
  }

  /** The rollout files of one thread, found by name alone. */
  function rolloutsOf(/** @type {string} */ home, /** @type {string} */ id) {
    const list = (/** @type {string} */ dir) => {
      try {
        return fs.readdirSync(dir).map(name => path.join(dir, name));
      } catch {
        return [];
      }
    };
    return list(path.join(home, "sessions")).flatMap(list).flatMap(list).flatMap(list)
      .filter(file => ROLLOUT.exec(file)?.[2].toLowerCase() === id.toLowerCase());
  }

  /** The one thread the user talks to among the files a level of processes holds open. */
  function codexThread(/** @type {string[]} */ files) {
    let rollouts = [...new Set(files.filter(file => ROLLOUT.test(file)))];
    const locks = [...new Set(files.filter(file => WRITER_LOCK.test(file)))];
    if (!rollouts.length) {
      rollouts = locks.flatMap(lock => {
        const [, home, id] = /** @type {RegExpExecArray} */ (WRITER_LOCK.exec(lock));
        return rolloutsOf(home, id);
      });
    }
    const roots = rollouts.filter(isUsersThread);
    if (roots.length === 1) {
      const [, home, id] = /** @type {RegExpExecArray} */ (ROLLOUT.exec(roots[0]));
      return { home, id, file: roots[0] };
    }
    if (rollouts.length || locks.length !== 1) return null;
    const [, home, id] = /** @type {RegExpExecArray} */ (WRITER_LOCK.exec(locks[0]));
    return { home, id, file: null };
  }

  /** @param {ReturnType<typeof family>} levels */
  function codex(levels) {
    const open = openFiles(levels.flat().map(entry => entry.pid));
    let thread = null;
    for (const level of levels) {
      const files = level.flatMap(entry => open.get(entry.pid) ?? []);
      if (!files.some(file => ROLLOUT.test(file) || WRITER_LOCK.test(file))) continue;
      thread = codexThread(files);
      break;
    }
    if (!thread) return [];
    const { home, id, file } = thread;
    const events = !file ? [] : records(file, TRANSCRIPT_BYTES)
      .filter(record => record.type === "event_msg" && record.payload?.type === "user_message"
        && typeof record.payload.message === "string")
      .map(record => ({ text: record.payload.message, timestamp: time(record.timestamp) }));
    if (events.length) return events;
    return records(path.join(home, "history.jsonl"), HISTORY_BYTES)
      .filter(record => record.session_id === id && typeof record.text === "string")
      .map(record => ({ text: record.text, timestamp: typeof record.ts === "number" ? time(record.ts * 1000) : null }));
  }

  /** Read only the active agent's pane on this host. */
  function hookEvents({ kind, pane, pid }, levels) {
    if (!Array.isArray(pane) || !pane[1] || !/^[a-z][a-z0-9-]*$/.test(kind)) return [];
    const home = os.homedir();
    if (!fs.existsSync(path.join(home, ".local", "share", "lane", "prompt-hooks", kind + ".enabled"))) return [];
    const key = require("node:crypto").createHash("sha256").update(JSON.stringify([kind, ...pane])).digest("hex");
    const file = path.join(home, ".local", "state", "lane", "prompt-hooks", key + ".json");
    if (!fs.existsSync(file)) return [];
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_REPLY) return [];
    const { events, pids, owner } = JSON.parse(slice(file, 0, stat.size));
    if (!Array.isArray(events) || !Array.isArray(pids)) return [];
    if (pid && !pids.includes(pid)) return [];
    if (!pid || pane[0] === "tmux") {
      // The pane shell can outlive many agents.
      if (!Number.isInteger(owner) || owner < 2 || !pids.includes(owner)) return [];
      try { process.kill(owner, 0); } catch { return []; }
    }
    const since = Math.max(Date.now() - 7 * 86400000, (levels[0]?.[0]?.startMs ?? 0) - START_SLACK_MS);
    return events.filter(event => typeof event?.text === "string" && Number.isFinite(event.timestamp) && event.timestamp >= since);
  }

  const events = [];
  try {
    const request = JSON.parse(Buffer.from(process.argv.slice(1).join(""), "base64").toString("utf8"));
    const sources = { claude, codex };
    const hasPid = Number.isInteger(request.pid) && request.pid > 1;
    if (hasPid || request.pane) {
      const levels = hasPid ? family(request.pid) : [];
      const source = hasPid && Object.hasOwn(sources, request.kind) && sources[request.kind];
      const native = source ? source(levels) : [];
      const found = native.length ? native : hookEvents(request, levels);
      let size = 0;
      for (const event of found.slice(-MAX_EVENTS).reverse()) {
        const text = event.text.slice(0, MAX_TEXT);
        size += Buffer.byteLength(text);
        if (size > MAX_REPLY) break;
        events.unshift({ text, timestamp: event.timestamp });
      }
    }
  } catch {}
  process.stdout.write(JSON.stringify({ events }));
}

/** The `node -e` argument, encoded the way the diff helper's is. */
export const PROMPT_HELPER_SCRIPT =
  `eval(Buffer.from("${Buffer.from(`(${helper.toString()})()`, "utf8").toString("base64")}","base64").toString())`;
