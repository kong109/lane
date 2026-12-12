import { join } from "node:path";
import { extractExecutableStem, KNOWN_AGENT_KINDS } from "../agents.mjs";
import { buildStatusObservation, decodeRef, encodeRef, rexArgs } from "../drivers/rex.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {(args: string[]) => Promise<any>} RexCall runs one Rex command and returns its parsed JSON
 * @typedef {{
 *   blockId: string,
 *   sessionId: string,
 *   windowId: string,
 *   order: number,
 *   terminal: boolean,
 *   sessionName?: string,
 *   tabName?: string,
 * }} RexBlock one placed block, with its window's position among every window of the server and the labels
 *   of the session and window that hold it
 * @typedef {RexBlock & {
 *   session: string,
 *   seen: AgentObservation,
 *   cwd: string | null,
 *   kind: string | null,
 * }} RexAgent a block with an agent in its foreground; `session` is a LaneDriver pane reference
 * @typedef {{
 *   host: string | null,
 *   sessionId: string,
 *   windowId: string | null,
 *   blockId: string | null,
 *   blockIds: string[],
 *   whole: boolean,
 * }} RexTarget what one Rex reference names: `blockId` is the pane a driver reads, `blockIds` its window
 */

const CALL_TIMEOUT_MS = 8_000;
const PROBE_WIDTH = 8;
const TERMINAL = "com.superlogical.terminal";
const NO_METHOD = /has no method|unknown method/i;

/**
 * @param {Context} context
 * @param {string | null} rexHost Rex's name for the machine, `null` for this one
 * @returns {RexCall}
 */
export function rexCall(context, rexHost) {
  const dir = context.env?.REX_BIN_DIR?.trim();
  const bin = dir ? join(dir, "rex") : "rex";
  return async (args) => {
    const result = await context.local.exec([bin, ...rexArgs(rexHost, args)], { timeoutMs: CALL_TIMEOUT_MS });
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `rex exited with ${result.code}`);
    }
    return JSON.parse(result.stdout);
  };
}

/**
 * The Rex session this process runs in, or `null` outside Rex.
 *
 * @param {Context} context
 * @returns {Promise<string | null>}
 */
export async function currentRexSession(context) {
  if (!context.env?.REX_BLOCK?.trim()) return null;
  try {
    const who = await rexCall(context, null)(["whoami", "--json"]);
    const id = who?.location?.session_id ?? who?.session_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * What a lane's Rex reference covers, or `null` when it is not a Rex reference.
 *
 * @param {string} session
 * @returns {RexTarget | null}
 */
export function rexTarget(session) {
  try {
    const ref = decodeRef(session);
    const blockIds = ref.blockIds?.length ? ref.blockIds : ref.blockId ? [ref.blockId] : [];
    return {
      host: ref.host, sessionId: ref.sessionId, windowId: ref.windowId, blockId: ref.blockId, blockIds,
      whole: ref.kind === "session",
    };
  } catch {
    return null;
  }
}

/**
 * @param {RexTarget} target
 * @param {RexBlock} block
 * @returns {boolean}
 */
export function covers(target, block) {
  if (target.sessionId !== block.sessionId) return false;
  return target.whole || target.windowId === block.windowId || target.blockIds.includes(block.blockId);
}

/** @param {any} window */
function blocksOf(window) {
  const listed = Array.isArray(window?.layers)
    ? window.layers.flatMap((layer) => (Array.isArray(layer?.blocks) ? layer.blocks : []))
    : Array.isArray(window?.blocks) ? window.blocks : window?.block_ids ?? [];
  return listed.map((block) => (typeof block === "string" ? { block_id: block } : block))
    .filter((block) => typeof block?.block_id === "string" && block.block_id);
}

/**
 * Every placed block on one Rex server, in session, window and layout order.
 *
 * @param {RexCall} call
 * @returns {Promise<RexBlock[]>}
 */
export async function locateBlocks(call) {
  const listed = await call(["ls", "--json"]);
  const sessions = (Array.isArray(listed) ? listed : listed?.sessions ?? [])
    .map((session) => ({ id: session?.session_id ?? session?.id, label: session?.label }))
    .filter(({ id }) => typeof id === "string" && id);
  const views = await Promise.all(
    sessions.map(({ id }) => call(["session", "inspect", id, "--json"]).catch(() => null)),
  );
  /** @type {RexBlock[]} */
  const blocks = [];
  let order = 0;
  views.forEach((view, index) => {
    const { id: sessionId, label } = sessions[index];
    const sessionName = view?.label ?? label;
    for (const window of view?.windows ?? view?.initial_windows ?? []) {
      const windowId = window?.window_id ?? window?.id;
      if (typeof windowId !== "string") continue;
      for (const block of blocksOf(window)) {
        blocks.push({
          blockId: block.block_id, sessionId, windowId, order,
          terminal: block.creator_name === undefined || block.creator_name === TERMINAL,
          sessionName, tabName: window.label,
        });
      }
      order += 1;
    }
  });
  return blocks;
}

/**
 * The agent CLI that one of `names` belongs to: `claude` for `claude.exe`, `claude-code` or `claude-yolo`.
 *
 * @param {unknown[]} names program names, app names and configured agent names, most trusted first
 * @returns {string | null}
 */
export function knownKind(names) {
  for (const name of names) {
    if (typeof name !== "string" || !name) continue;
    const stem = extractExecutableStem(name).toLowerCase();
    const kind = KNOWN_AGENT_KINDS.find((known) => stem === known || stem.startsWith(`${known}-`));
    if (kind) return kind;
  }
  return null;
}

/**
 * @param {RexCall} call
 * @param {{ short: boolean }} naming
 * @param {RexBlock} block
 * @param {string} method
 */
async function blockMethod(call, naming, block, method) {
  const run = (name) => call(["block", "call", "-s", block.sessionId, "-b", block.blockId, name]);
  if (!naming.short) return run(`${TERMINAL}.${method}`);
  try {
    return await run(method);
  } catch (err) {
    if (!NO_METHOD.test(err.message)) throw err;
    naming.short = false;
    return run(`${TERMINAL}.${method}`);
  }
}

/**
 * @param {RexCall} call
 * @param {string | null} rexHost
 * @param {{ short: boolean }} naming
 * @param {RexBlock} block
 * @param {number} nowMs
 * @returns {Promise<RexAgent | null>}
 */
async function probe(call, rexHost, naming, block, nowMs) {
  const running = await blockMethod(call, naming, block, "process");
  if (!buildStatusObservation({ programStatus: [], process: running, hostNowMs: nowMs })) return null;
  const [status, titled] = await Promise.all([
    blockMethod(call, naming, block, "program_status"),
    blockMethod(call, naming, block, "title").catch(() => null),
  ]);
  const title = typeof titled === "string" ? titled : titled?.title ?? titled?.effective;
  const serverMs = Date.parse(status?.now ?? status?.server_time ?? "");
  const seen = buildStatusObservation({
    programStatus: status, process: running,
    title: typeof title === "string" && title ? title : undefined,
    hostNowMs: Number.isFinite(serverMs) ? serverMs : nowMs,
  });
  const records = Array.isArray(status) ? status : status?.records ?? status?.statuses ?? [];
  const kind = knownKind([
    ...records.flatMap((record) => [record?.effective_app, record?.app]),
    running.foreground.name, running.foreground.argv0,
  ]);
  // A program that neither reports a status nor is a known agent CLI is an editor or a server.
  if (!seen || (seen.changedAt === null && kind === null)) return null;
  const cwd = running.foreground.cwd;
  return {
    ...block,
    session: encodeRef({
      v: 1, kind: "pane", host: rexHost, sessionId: block.sessionId, windowId: block.windowId, blockId: block.blockId,
    }),
    seen,
    cwd: typeof cwd === "string" && cwd ? cwd : null,
    kind: kind ?? (seen.app ? extractExecutableStem(seen.app).toLowerCase() : null),
  };
}

/**
 * Find the agents running in `blocks`. A block that cannot be read is skipped.
 *
 * @param {RexCall} call
 * @param {string | null} rexHost
 * @param {RexBlock[]} blocks
 * @param {number} nowMs
 * @returns {Promise<RexAgent[]>}
 */
export async function probeAgents(call, rexHost, blocks, nowMs) {
  const naming = { short: true };
  const queue = blocks.filter((block) => block.terminal);
  /** @type {Array<RexAgent | null>} */
  const found = new Array(queue.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PROBE_WIDTH, queue.length) }, async () => {
    while (next < queue.length) {
      const index = next++;
      found[index] = await probe(call, rexHost, naming, queue[index], nowMs).catch(() => null);
    }
  }));
  return found.filter((agent) => agent !== null);
}
