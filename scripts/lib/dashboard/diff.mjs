import { HELPER_SCRIPT } from "./diff-helper.mjs";
import {
  displayColored,
  displayLine,
  displayPath,
  hunkPatch,
  hunkStats,
  parseDiff,
  plainText,
  splitHunk,
  stageableHunks,
  stagedOffset,
} from "./diff-parse.mjs";

/** @typedef {import("../types.mjs").Context} Context */
/** @typedef {import("../types.mjs").Io} Io */
/** @typedef {import("../types.mjs").Lane} Lane */
/** @typedef {import("./diff-parse.mjs").Hunk} Hunk */

/** @typedef {"wip" | "review" | "patch"} DiffMode */

/**
 * The part of a dashboard row the diff view reads.
 * @typedef {object} DiffRow
 * @property {string} host
 * @property {string} path
 * @property {Lane | null} [lane]
 * @property {string | null} [mux]
 * @property {string | null} [base]
 */

/**
 * What the renderer draws. `lines` are safe to print: raw diff text with no control characters,
 * or delta output reduced to colour sequences.
 * @typedef {object} Diff
 * @property {DiffMode} mode
 * @property {string[]} lines
 * @property {Array<{ path: string, line: number }>} files where each file starts in `lines`; in
 *   patch mode, the current hunk's file
 * @property {number} scroll index of the first visible line
 * @property {number} added in patch mode, of the current hunk
 * @property {number} deleted
 * @property {number} [hunkIndex] zero-based; patch mode only
 * @property {number} [hunkCount]
 * @property {Hunk["state"]} [hunkState]
 * @property {string} [comment] the comment being typed; absent outside comment entry
 * @property {boolean} [loading]
 */

/** @typedef {{ type: "key", key: string, raw?: string } | { type: "paste", text: string } | { type: "mouse" }} DiffInput */
/** @typedef {{ type: "closeDiff" | "quit" | "help" | "palette" | "commit" | "merge" } | { type: "send", text: string }} DiffEffect */

/**
 * What a diff remembers between events. The target is fixed when the diff loads, so a selection
 * that moves underneath an open diff cannot redirect a staging command to another worktree.
 * @typedef {object} Session
 * @property {{ host: string, path: string, mux: Lane["mux"] }} target
 * @property {string | null} base
 * @property {string} top the worktree root, where patches apply
 * @property {boolean} hasDelta
 * @property {Hunk[]} hunks patch mode only
 * @property {number} index
 * @property {number} unstageable untracked files too large to offer in patch mode
 * @property {Array<{ patch: string, hunk: Hunk | null, path: string }>} undo staged patches, newest
 *   last. `hunk` is null once the hunk list it came from has been reloaded.
 */

const EMPTY = {
  wip: "No uncommitted changes",
  review: "No commits on this branch yet",
  patch: "No unstaged changes",
};
const TIMEOUT_MS = 60_000;

/** @type {WeakMap<Diff, Session>} */
const SESSIONS = new WeakMap();

/** @param {string} latin1 */
function toBase64(latin1) {
  return Buffer.from(latin1, "latin1").toString("base64");
}

/** @param {string} base64 */
function fromBase64(base64) {
  return Buffer.from(base64, "base64").toString("latin1");
}

/**
 * Patch bytes one request may carry in argv. The whole command line is one argument to the
 * remote shell, which Linux caps at 128 KiB and Windows at far less.
 * @param {Io} io
 */
function requestBudget(io) {
  return io.os === "windows" ? 4_000 : 30_000;
}

/**
 * @param {Io} io
 * @param {Record<string, unknown>} request
 * @returns {Promise<any>}
 */
async function call(io, request) {
  const arg = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
  const res = await io.exec(["node", "-e", HELPER_SCRIPT, "--", arg], { timeoutMs: TIMEOUT_MS });
  const message = (/** @type {string} */ text) => plainText(text).replace(/\s+/g, " ").trim();
  let reply;
  try {
    reply = JSON.parse(res.stdout);
  } catch {
    throw new Error(message(res.stderr) || `diff helper exited with ${res.code}`);
  }
  if (typeof reply?.error === "string") throw new Error(message(reply.error));
  return reply;
}

/** @param {Context} context @param {Session} session */
function hostIo(context, session) {
  return context.ioFor(session.target.host, session.target.mux);
}

/**
 * The lines shown for a hunk, and quoted in a comment about it.
 * @param {Hunk} hunk
 * @returns {string[]} latin1
 */
function hunkLines(hunk) {
  if (!hunk.whole) return hunkPatch(hunk).split("\n").slice(hunk.fileHeader.length, -1);
  const binary = hunk.fileHeader.indexOf("GIT binary patch");
  return binary === -1 ? hunk.fileHeader : [...hunk.fileHeader.slice(0, binary), "Binary file"];
}

/**
 * Renders the current hunk and as many after it as one request holds, so stepping through
 * hunks does not cost a round trip to the host each time.
 * @param {Context} context
 * @param {Session} session
 */
async function renderHunks(context, session) {
  const current = session.hunks[session.index];
  if (!session.hasDelta || current.rendered !== undefined) return;
  const io = await hostIo(context, session);
  let budget = requestBudget(io);
  /** @type {Array<{ hunk: Hunk, patch: string }>} */
  const batch = [];
  for (const hunk of session.hunks.slice(session.index)) {
    if (hunk.rendered !== undefined) continue;
    const patch = hunk.whole ? null : hunkPatch(hunk);
    if (patch === null || patch.length > requestBudget(io)) {
      hunk.rendered = null;
      continue;
    }
    budget -= patch.length;
    if (budget < 0) break;
    batch.push({ hunk, patch });
  }
  if (batch.length === 0) return;
  try {
    const reply = await call(io, { op: "render", patches: batch.map(entry => toBase64(entry.patch)) });
    for (const [index, { hunk }] of batch.entries()) {
      const rendered = reply.delta?.[index];
      hunk.rendered = typeof rendered === "string" ? displayColored(fromBase64(rendered)) : null;
    }
  } catch {
    session.hasDelta = false;
  }
}

/**
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 */
async function showHunk(context, diff, session) {
  const hunk = session.hunks[session.index];
  diff.scroll = 0;
  diff.hunkCount = session.hunks.length;
  diff.hunkIndex = hunk ? session.index : 0;
  if (!hunk) {
    delete diff.hunkState;
    const note = session.unstageable > 0 ? [`${session.unstageable} untracked file(s) too large to stage here`] : [];
    Object.assign(diff, { lines: [EMPTY.patch, ...note], files: [], added: 0, deleted: 0 });
    return;
  }
  await renderHunks(context, session);
  diff.hunkState = hunk.state;
  diff.files = [{ path: displayPath(hunk.file.path), line: 0 }];
  diff.lines = hunk.rendered ?? hunkLines(hunk).map(displayLine);
  Object.assign(diff, hunkStats(hunk));
}

/**
 * Reads the worktree and fills `diff` for `mode`.
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 * @param {DiffMode} mode
 */
async function open(context, diff, session, mode) {
  const io = await hostIo(context, session);
  const reply = await call(io, { op: "diff", cwd: session.target.path, mode, base: session.base, delta: true });
  const raw = fromBase64(reply.raw);
  const files = parseDiff(raw);
  session.top = reply.top;
  session.hasDelta = reply.hasDelta === true;
  diff.mode = mode;
  diff.scroll = 0;
  delete diff.comment;
  if (mode === "patch") {
    session.hunks = stageableHunks(files);
    session.index = 0;
    session.unstageable = reply.skipped;
    for (const entry of session.undo) entry.hunk = null;
    await showHunk(context, diff, session);
    return;
  }
  session.hunks = [];
  session.undo = [];
  delete diff.hunkIndex;
  delete diff.hunkCount;
  delete diff.hunkState;
  diff.added = 0;
  diff.deleted = 0;
  for (const hunk of files.flatMap(file => file.hunks)) {
    const stats = hunkStats(hunk);
    diff.added += stats.added;
    diff.deleted += stats.deleted;
  }
  const rendered = Array.isArray(reply.delta) && reply.delta.length === files.length ? reply.delta : null;
  if (rendered) {
    diff.lines = [];
    diff.files = files.map((file, index) => {
      const line = diff.lines.length;
      diff.lines.push(...displayColored(fromBase64(rendered[index])));
      return { path: displayPath(file.path), line };
    });
  } else {
    diff.lines = raw.split("\n").slice(0, raw.endsWith("\n") || raw === "" ? -1 : undefined).map(displayLine);
    diff.files = files.map(file => ({ path: displayPath(file.path), line: file.start }));
  }
  if (reply.skipped > 0) diff.lines.push(`${reply.skipped} untracked file(s) not shown`);
  if (diff.lines.length === 0) diff.lines = [EMPTY[mode]];
}

/**
 * @param {Context} context
 * @param {DiffRow} row
 * @param {Lane["mux"]} mux
 * @param {DiffMode} mode
 * @param {string | null} [base] branch that review mode compares against
 * @returns {Promise<Diff>}
 */
export async function loadDiff(context, row, mux, mode, base) {
  /** @type {Diff} */
  const diff = { mode, lines: [], files: [], scroll: 0, added: 0, deleted: 0 };
  /** @type {Session} */
  const session = {
    target: { host: row.host, path: row.path, mux: row.lane?.mux ?? /** @type {Lane["mux"] | null} */ (row.mux) ?? mux },
    base: base ?? row.base ?? null,
    top: row.path,
    hasDelta: false,
    hunks: [],
    index: 0,
    unstageable: 0,
    undo: [],
  };
  await open(context, diff, session, mode);
  SESSIONS.set(diff, session);
  return diff;
}

/**
 * @param {Context} context
 * @param {Session} session
 * @param {string} patch latin1
 * @param {boolean} reverse
 */
async function applyToIndex(context, session, patch, reverse) {
  const io = await hostIo(context, session);
  const budget = requestBudget(io);
  if (patch.length <= budget) {
    await call(io, { op: "apply", cwd: session.top, patch: toBase64(patch), reverse });
    return;
  }
  /** @type {string | undefined} */
  let file;
  for (let at = 0; at < patch.length; at += budget) {
    ({ file } = await call(io, { op: "stash", file, data: toBase64(patch.slice(at, at + budget)) }));
  }
  await call(io, { op: "apply", cwd: session.top, file, reverse });
}

/**
 * Moves to the next hunk. Past the last one the diff is read again, which brings back
 * whatever was skipped.
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 */
async function advance(context, diff, session) {
  session.index += 1;
  if (session.index >= session.hunks.length) await open(context, diff, session, "patch");
  else await showHunk(context, diff, session);
}

/**
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 */
async function stage(context, diff, session) {
  const hunk = session.hunks[session.index];
  if (!hunk) return;
  if (hunk.state !== "staged") {
    const patch = hunkPatch(hunk, stagedOffset(session.hunks, hunk));
    await applyToIndex(context, session, patch, false);
    hunk.state = "staged";
    session.undo.push({ patch, hunk, path: hunk.file.path });
  }
  await advance(context, diff, session);
}

/**
 * Unstages the most recently staged hunk. Undo is strictly last-in first-out, so the index is
 * exactly as that hunk's patch left it and the same bytes reverse cleanly.
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 */
async function undo(context, diff, session) {
  const entry = session.undo.at(-1);
  if (!entry) return;
  await applyToIndex(context, session, entry.patch, true);
  session.undo.pop();
  if (entry.hunk) {
    entry.hunk.state = "pending";
    session.index = session.hunks.indexOf(entry.hunk);
  } else {
    await open(context, diff, session, "patch");
    session.index = Math.max(0, session.hunks.findIndex(hunk => hunk.file.path === entry.path));
  }
  await showHunk(context, diff, session);
}

/**
 * @param {Hunk} hunk
 * @param {string} comment
 */
function commentText(hunk, comment) {
  const path = displayPath(hunk.file.path);
  const body = hunkLines(hunk).map(plainText);
  const ticks = Math.max(2, ...body.map(line => /`+/.exec(line)?.[0].length ?? 0)) + 1;
  const fence = "`".repeat(ticks);
  const where = hunk.whole ? path : `${path}:${Math.max(1, hunk.newStart)}`;
  return `${where}\n\n${fence}diff\n${body.join("\n")}\n${fence}\n\n${comment}`;
}

/**
 * @param {Diff} diff
 * @param {number} by
 * @param {number} pageSize
 */
function scrollBy(diff, by, pageSize) {
  const last = Math.max(0, diff.lines.length - Math.max(1, Math.floor(pageSize) || 1));
  diff.scroll = Math.min(last, Math.max(0, diff.scroll + by));
}

/**
 * Keys that scroll in every mode. Returns false when the key is not one of them.
 * @param {Diff} diff
 * @param {string} key
 * @param {number} pageSize
 */
function scrollKey(diff, key, pageSize) {
  const page = Math.max(1, Math.floor(pageSize) || 1);
  const moves = { "Ctrl+d": page, PageDown: page, "Ctrl+u": -page, PageUp: -page, Home: -Infinity, End: Infinity };
  if (!Object.hasOwn(moves, key)) return false;
  scrollBy(diff, moves[/** @type {keyof typeof moves} */ (key)], pageSize);
  return true;
}

/**
 * @param {Diff} diff
 * @param {Session} session
 * @param {DiffInput} event
 * @returns {DiffEffect | null}
 */
function commentEvent(diff, session, event) {
  const typed = (/** @type {string} */ text) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  if (event.type === "paste") {
    diff.comment += typed(event.text.replace(/\r\n/g, " "));
    return null;
  }
  if (event.type !== "key") return null;
  const { key } = event;
  if (key === "Ctrl+c") return { type: "quit" };
  if (key === "Esc") {
    delete diff.comment;
  } else if (key === "Backspace") {
    diff.comment = [...(diff.comment ?? "")].slice(0, -1).join("");
  } else if (key === "Enter") {
    const comment = (diff.comment ?? "").trim();
    const hunk = session.hunks[session.index];
    delete diff.comment;
    if (comment && hunk) return { type: "send", text: commentText(hunk, comment) };
  } else if ([...key].length === 1) {
    diff.comment += typed(key);
  }
  return null;
}

/**
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 * @param {string} key
 * @returns {Promise<DiffEffect | null>}
 */
async function patchKey(context, diff, session, key) {
  const hunk = session.hunks[session.index];
  switch (key) {
    case "y":
      await stage(context, diff, session);
      break;
    case "n":
      if (!hunk) break;
      if (hunk.state === "pending") hunk.state = "skipped";
      await advance(context, diff, session);
      break;
    case "u":
      await undo(context, diff, session);
      break;
    case "s": {
      const pieces = hunk && hunk.state !== "staged" ? splitHunk(hunk) : null;
      if (!pieces) break;
      session.hunks.splice(session.index, 1, ...pieces);
      await showHunk(context, diff, session);
      break;
    }
    case "o":
      if (hunk) diff.comment = "";
      break;
    case "j":
    case "Down":
    case "k":
    case "Up": {
      const next = session.index + (key === "j" || key === "Down" ? 1 : -1);
      if (next < 0 || next >= session.hunks.length) break;
      session.index = next;
      await showHunk(context, diff, session);
      break;
    }
    case "q":
    case "Esc":
      await open(context, diff, session, "wip");
      break;
    default:
  }
  return null;
}

/**
 * @param {Context} context
 * @param {Diff} diff
 * @param {Session} session
 * @param {string} key
 * @param {number} pageSize
 * @returns {Promise<DiffEffect | null>}
 */
async function viewKey(context, diff, session, key, pageSize) {
  switch (key) {
    case "Tab":
      await open(context, diff, session, diff.mode === "wip" ? "review" : "wip");
      break;
    case "a":
      if (diff.mode === "wip") await open(context, diff, session, "patch");
      break;
    case "j":
    case "Down":
      scrollBy(diff, 1, pageSize);
      break;
    case "k":
    case "Up":
      scrollBy(diff, -1, pageSize);
      break;
    case "c":
      return { type: "commit" };
    case "m":
      return { type: "merge" };
    case "q":
    case "Esc":
      return { type: "closeDiff" };
    default:
  }
  return null;
}

/**
 * Handles one key or paste for an open diff, changing `diff` in place.
 * @param {Context} context
 * @param {DiffRow} row
 * @param {Lane["mux"]} mux
 * @param {Diff} diff
 * @param {DiffInput} event
 * @param {number} pageSize number of diff lines on screen
 * @param {string | null} [base]
 * @returns {Promise<DiffEffect | null>}
 */
export async function diffEvent(context, row, mux, diff, event, pageSize, base) {
  let session = SESSIONS.get(diff);
  if (!session) {
    // A diff this module did not load, such as a copy: read it again for the row given.
    const fresh = await loadDiff(context, row, mux, diff.mode, base);
    session = /** @type {Session} */ (SESSIONS.get(fresh));
    Object.assign(diff, fresh);
    SESSIONS.set(diff, session);
  }
  if (diff.comment !== undefined) return commentEvent(diff, session, event);
  if (event.type !== "key") return null;
  const { key } = event;
  if (key === "Ctrl+c") return { type: "quit" };
  if (key === ":") return { type: "palette" };
  if (key === "?") return { type: "help" };
  if (scrollKey(diff, key, pageSize)) return null;
  if (diff.mode === "patch") return patchKey(context, diff, session, key);
  return viewKey(context, diff, session, key, pageSize);
}
