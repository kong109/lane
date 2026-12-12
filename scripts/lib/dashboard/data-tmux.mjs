import { extractExecutableStem } from "../agents.mjs";
import { knownKind } from "./data-rex.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {(args: string[]) => Promise<string>} TmuxCall runs one tmux command and returns what it printed
 * @typedef {{
 *   paneId: string,
 *   windowId: string,
 *   sessionIds: string[],
 *   sessionNames: string[],
 *   windowName: string,
 *   order: number,
 *   dead: boolean,
 *   tty: string,
 *   command: string,
 *   cwd: string | null,
 *   activeAt: string | null,
 *   title: string,
 * }} TmuxPane one pane, with its position among every pane of the server; a window linked into several
 *   sessions lists each of them, `sessionNames` in step with `sessionIds`
 * @typedef {{ epoch: string | null, panes: TmuxPane[] }} TmuxListing `epoch` names the running server
 * @typedef {TmuxPane & {
 *   session: string,
 *   seen: AgentObservation,
 *   kind: string,
 * }} TmuxAgent a pane with an agent in its foreground; `session` is a LaneDriver reference to that pane alone
 * @typedef {{ scope: "session" | "window" | "pane", targetId: string, paneId: string, epoch: string }} TmuxTarget
 */

const CALL_TIMEOUT_MS = 8_000;
// The tmux driver writes references in this form and keeps its parser private.
const REF = /^tmux:(session|window|pane):([$@%]\d+):(%\d+):(\d+-\d+)$/;
const SCOPE_SIGIL = { session: "$", window: "@", pane: "%" };
const NO_SERVER = /no server running|error connecting to|no sessions/i;
const FORMAT = [
  "#{pid}-#{start_time}", "#{session_id}", "#{window_id}", "#{pane_id}", "#{pane_dead}", "#{pane_tty}",
  "#{pane_current_command}", "#{window_activity}", "#{host}", "#{host_short}",
  // The names go ahead of the path and title, so a tab in either of those cannot shift them.
  "#{session_name}", "#{window_name}", "#{pane_current_path}", "#{pane_title}",
].join("\t");
// Programs that run an agent CLI as a script, so the agent's name is their first argument.
const RUNNERS = new Set(["node", "nodejs", "bun", "deno", "sh", "bash", "dash", "zsh"]);

/**
 * @param {Context} context
 * @returns {TmuxCall} talks to the server this process runs in, or else to the default one
 */
export function tmuxCall(context) {
  const socket = context.env?.TMUX?.split(",")[0]?.trim();
  const prefix = socket ? ["tmux", "-S", socket] : ["tmux"];
  return async (args) => {
    const result = await context.local.exec([...prefix, ...args], { timeoutMs: CALL_TIMEOUT_MS });
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `tmux exited with ${result.code}`);
    }
    return result.stdout;
  };
}

/**
 * Every pane of one tmux server, in session, window and pane order. A machine with no server has none.
 *
 * @param {TmuxCall} call
 * @returns {Promise<TmuxListing>}
 */
export async function listPanes(call) {
  let printed;
  try {
    printed = await call(["list-panes", "-a", "-F", FORMAT]);
  } catch (err) {
    if (NO_SERVER.test(err.message)) return { epoch: null, panes: [] };
    throw err;
  }
  /** @type {Map<string, TmuxPane>} */
  const panes = new Map();
  let epoch = null;
  for (const line of printed.split(/\r?\n/)) {
    const [
      token = "", sessionId, windowId, paneId, dead, tty, command, activity, host, hostShort,
      sessionName, windowName, cwd, ...rest
    ] = line.split("\t");
    if (!/^\d+-\d+$/.test(token) || !/^\$\d+$/.test(sessionId) || !/^@\d+$/.test(windowId) || !/^%\d+$/.test(paneId)) {
      continue;
    }
    epoch ??= token;
    const known = panes.get(paneId);
    if (known) {
      if (!known.sessionIds.includes(sessionId)) {
        known.sessionIds.push(sessionId);
        known.sessionNames.push(sessionName);
      }
      continue;
    }
    const title = rest.join("\t");
    const activeSecs = Number(activity);
    panes.set(paneId, {
      paneId, windowId, sessionIds: [sessionId], sessionNames: [sessionName], windowName, order: panes.size,
      dead: dead === "1",
      tty: tty.replace(/^\/dev\//, ""), command, cwd: cwd || null,
      activeAt: activeSecs > 0 ? new Date(activeSecs * 1000).toISOString() : null,
      // A pane nothing has named carries the machine's name.
      title: title === host || title === hostShort ? "" : title,
    });
  }
  return { epoch, panes: [...panes.values()] };
}

/**
 * What a lane's tmux reference names, or `null` when it is not a tmux reference.
 *
 * @param {unknown} session
 * @returns {TmuxTarget | null}
 */
export function tmuxTarget(session) {
  const match = typeof session === "string" ? REF.exec(session) : null;
  if (!match || !match[2].startsWith(SCOPE_SIGIL[match[1]])) return null;
  return { scope: /** @type {TmuxTarget["scope"]} */ (match[1]), targetId: match[2], paneId: match[3], epoch: match[4] };
}

/**
 * @param {TmuxTarget | null} target
 * @param {TmuxPane} pane
 * @param {string | null} epoch the listing the pane came from
 * @returns {boolean}
 */
export function covers(target, pane, epoch) {
  if (!target || target.epoch !== epoch) return false;
  if (target.scope === "session") return pane.sessionIds.includes(target.targetId);
  return target.scope === "window" ? pane.windowId === target.targetId : pane.paneId === target.paneId;
}

/**
 * The panes a reference names: its whole session or window, or its one pane.
 *
 * @param {TmuxListing} listing
 * @param {string} session
 * @returns {TmuxPane[]}
 */
export function panesOf(listing, session) {
  const target = tmuxTarget(session);
  return listing.panes.filter((pane) => covers(target, pane, listing.epoch));
}

/**
 * The names of the session and window around the pane a reference reads, wherever that pane is now.
 *
 * @param {TmuxListing} listing
 * @param {string} session
 * @returns {{ sessionName: string, tabName: string } | undefined}
 */
export function namesOf(listing, session) {
  const target = tmuxTarget(session);
  if (!target || target.epoch !== listing.epoch) return undefined;
  const pane = listing.panes.find((listed) => listed.paneId === target.paneId);
  if (!pane) return undefined;
  const linked = target.scope === "session" ? pane.sessionIds.indexOf(target.targetId) : -1;
  return { sessionName: pane.sessionNames[Math.max(linked, 0)], tabName: pane.windowName };
}

/**
 * The same reference narrowed to its one pane, so that closing it leaves the rest of its window and
 * session alone.
 *
 * @param {string} session
 * @returns {{ session: string, narrowed: boolean }}
 */
export function paneOnlyRef(session) {
  const target = tmuxTarget(session);
  if (!target) return { session, narrowed: false };
  return { session: `tmux:pane:${target.paneId}:${target.paneId}:${target.epoch}`, narrowed: true };
}

/**
 * @param {string} args one process's command line
 * @returns {string | null} the agent CLI it runs
 */
function programKind(args) {
  const words = args.trim().split(/\s+/);
  const direct = knownKind([words[0]]);
  if (direct) return direct;
  if (!RUNNERS.has(extractExecutableStem(words[0]).replace(/^-/, "").toLowerCase())) return null;
  return knownKind([words.slice(1).find((word) => !word.startsWith("-"))]);
}

/**
 * The agent CLI in the foreground of each terminal. A shell at its prompt is alone in its foreground
 * and names none.
 *
 * @param {Context} context
 * @returns {Promise<Map<string, string>>} terminal name, without `/dev/`, to agent kind
 */
async function foregroundAgents(context) {
  const result = await context.local.exec(
    ["ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "tpgid=", "-o", "tty=", "-o", "args="],
    { timeoutMs: CALL_TIMEOUT_MS },
  );
  if (result.code !== 0) throw new Error(result.stderr.trim() || `ps exited with ${result.code}`);
  /** @type {Map<string, { leader: boolean, kind: string }>} */
  const found = new Map();
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || match[2] !== match[3]) continue;
    const kind = programKind(match[5]);
    const leader = match[1] === match[2];
    if (kind && (leader || !found.has(match[4]))) found.set(match[4], { leader, kind });
  }
  return new Map([...found].map(([tty, { kind }]) => [tty, kind]));
}

/**
 * If tmux reports a shell or interpreter in place of an agent we recognized,
 * check that pane's foreground group again before sending any input.
 * @param {Context} context
 * @param {string} session
 * @param {string | null | undefined} kind
 * @param {AgentObservation} seen
 */
export async function sameAgent(context, session, kind, seen) {
  const expected = knownKind([kind]);
  if (!expected || knownKind([seen.app]) === expected) return true;
  const target = tmuxTarget(session);
  if (!target) return false;
  const listing = await listPanes(tmuxCall(context));
  if (listing.epoch !== target.epoch) return false;
  const pane = listing.panes.find(p => p.paneId === target.paneId);
  if (!pane || pane.dead) return false;
  const running = await foregroundAgents(context);
  return running.get(pane.tty) === expected;
}

/**
 * Find the agents running in the panes of `listing`, leaving out the panes in `skip`.
 *
 * @param {Context} context
 * @param {TmuxListing} listing
 * @param {Set<string>} skip pane ids that are already accounted for
 * @param {Date} now
 * @returns {Promise<TmuxAgent[]>}
 */
export async function findAgents(context, listing, skip, now) {
  const panes = listing.panes.filter((pane) => !pane.dead && !skip.has(pane.paneId));
  const kinds = panes.map((pane) => knownKind([pane.command]));
  if (kinds.includes(null)) {
    // tmux names only the program that leads the foreground, which for many agent CLIs is `node`.
    const running = await foregroundAgents(context).catch(() => new Map());
    panes.forEach((pane, index) => (kinds[index] ??= running.get(pane.tty) ?? null));
  }
  /** @type {TmuxAgent[]} */
  const agents = [];
  panes.forEach((pane, index) => {
    const kind = kinds[index];
    if (!kind) return;
    /** @type {AgentObservation} */
    const seen = { state: "unknown", changedAt: null, activeAt: pane.activeAt, now: now.toISOString(), app: pane.command };
    if (pane.title) seen.title = pane.title;
    agents.push({ ...pane, session: `tmux:pane:${pane.paneId}:${pane.paneId}:${listing.epoch}`, seen, kind });
  });
  return agents;
}
