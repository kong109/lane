import { join } from "node:path";
import { decodeRef, encodeRef, rexArgs } from "../drivers/rex.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {{ code: number, stdout: string, stderr: string }} ExecResult
 * @typedef {(host: string | null, args: string[], timeoutMs?: number) => Promise<ExecResult>} RexRun
 * @typedef {{ sessionId: string, windowId: string | null, blockId: string | null }} RexTarget
 * @typedef {{ client_id?: unknown, info?: { kind?: unknown, label?: unknown } | null, connection_state?: unknown, session_ids?: unknown }} ClientEntry
 * @typedef {{ host: string | null, app: string, sessionId: string, blockId: string }} ShownPane
 */

/** How long the app that shows the dashboard gets to answer a jump. */
export const APP_SELECT_TIMEOUT_MS = 1000;
/** How long an app gets to show a session of another Rex server. */
export const REMOTE_SELECT_TIMEOUT_MS = 10000;
const CALL_TIMEOUT_MS = 5000;
const EXEC_GRACE_MS = 2000;

export const REFUSED_MESSAGE =
  "Rex.app did not switch: Remote Control is off. Turn it on in Rex Settings.";

/**
 * Whether `session` is a Rex reference this module can act on.
 *
 * @param {string} session
 * @returns {boolean}
 */
export function isRexRef(session) {
  try {
    decodeRef(session);
    return true;
  } catch {
    return false;
  }
}

/**
 * Narrow a Rex reference to the one block it names, so closing it leaves the
 * rest of the window and session alone. References without a block are returned unchanged.
 *
 * @param {string} session
 * @returns {{ session: string, narrowed: boolean }}
 */
export function blockOnlyRef(session) {
  try {
    const ref = decodeRef(session);
    if (!ref.blockId) return { session, narrowed: false };
    return {
      session: encodeRef({
        v: 1,
        kind: "pane",
        host: ref.host,
        sessionId: ref.sessionId,
        windowId: ref.windowId,
        blockId: ref.blockId,
      }),
      narrowed: true,
    };
  } catch {
    return { session, narrowed: false };
  }
}

/**
 * @param {Context} context
 * @returns {RexRun}
 */
function rexRunner(context) {
  const dir = typeof context.env.REX_BIN_DIR === "string" ? context.env.REX_BIN_DIR.trim() : "";
  const bin = dir.length > 0 ? join(dir, "rex") : "rex";
  return (host, args, timeoutMs = CALL_TIMEOUT_MS) =>
    context.local.exec([bin, ...rexArgs(host, args)], { timeoutMs });
}

/**
 * @param {ExecResult} res
 * @returns {string}
 */
function detail(res) {
  const text = `${res.stderr ?? ""}`.trim() || `${res.stdout ?? ""}`.trim();
  return text.length > 0 ? text.split(/\r?\n/)[0] : `rex exited with status ${res.code}`;
}

/**
 * Run one Rex call that answers with JSON.
 *
 * @param {RexRun} run
 * @param {string | null} host
 * @param {string[]} args
 * @param {string} what
 * @returns {Promise<any>}
 */
async function callJson(run, host, args, what) {
  const res = await run(host, args);
  if (res.code !== 0) throw new Error(`${what} failed: ${detail(res)}`);
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new Error(`${what} returned unreadable output`);
  }
}

/**
 * Where a block lives now, or `null` when Rex no longer has it.
 *
 * @param {RexRun} run
 * @param {string | null} host
 * @param {string} blockId
 * @returns {Promise<{ sessionId: string, windowId: string | null } | null>}
 */
async function resolveBlock(run, host, blockId) {
  const answer = await callJson(
    run,
    host,
    ["api", "call", "target.resolve", JSON.stringify({ kinds: ["block"], queries: [blockId] })],
    "rex target.resolve",
  );
  const first = Array.isArray(answer?.results) ? answer.results[0] : null;
  if (!first || first.status !== "resolved" || typeof first.target?.session_id !== "string") {
    return null;
  }
  return {
    sessionId: first.target.session_id,
    windowId: typeof first.target.window_id === "string" ? first.target.window_id : null,
  };
}

/**
 * The session, tab and block a reference points at. A block is looked up
 * again because it can move to another tab after the reference was made.
 *
 * @param {RexRun} run
 * @param {ReturnType<typeof decodeRef>} ref
 * @returns {Promise<RexTarget>}
 */
async function locate(run, ref) {
  if (!ref.blockId) {
    return { sessionId: ref.sessionId, windowId: ref.windowId, blockId: null };
  }
  const found = await resolveBlock(run, ref.host, ref.blockId);
  if (!found) throw new Error("The agent's pane is gone; refresh the dashboard");
  return { sessionId: found.sessionId, windowId: found.windowId ?? ref.windowId, blockId: ref.blockId };
}

/**
 * @param {unknown} clients
 * @returns {Array<{ id: string, label: string | null, sessions: string[] }>}
 */
export function connectedApps(clients) {
  const list = Array.isArray(/** @type {any} */ (clients)?.clients)
    ? /** @type {ClientEntry[]} */ (/** @type {any} */ (clients).clients)
    : [];
  /** @type {Array<{ id: string, label: string | null, sessions: string[] }>} */
  const apps = [];
  for (const entry of list) {
    if (!entry || typeof entry.client_id !== "string") continue;
    if (entry.connection_state === "lost") continue;
    if (entry.info?.kind !== "app") continue;
    apps.push({
      id: entry.client_id,
      label: typeof entry.info.label === "string" && entry.info.label.length > 0 ? entry.info.label : null,
      sessions: Array.isArray(entry.session_ids)
        ? entry.session_ids.filter((id) => typeof id === "string")
        : [],
    });
  }
  return apps;
}

/**
 * The connected app a jump to another server switches: the one labeled
 * `wanted` when it is there, else the only one.
 *
 * @param {unknown} clients
 * @param {string | null} wanted
 * @param {string} server
 * @returns {string}
 */
export function pickApp(clients, wanted, server) {
  const apps = connectedApps(clients);
  if (wanted) {
    const labeled = apps.find((app) => app.label === wanted);
    if (labeled) return labeled.id;
  }
  if (apps.length === 0) throw new Error(`Rex.app is not connected to ${server}`);
  if (apps.length === 1) return apps[0].id;
  const names = apps.map((app) => app.label ?? app.id).join(", ");
  throw new Error(
    `${apps.length} Rex.app clients are connected to ${server} (${names}); jump from the one to switch`,
  );
}

/**
 * The dashboard's own block and session, or `null` outside Rex.
 *
 * @param {RexRun} run
 * @param {Record<string, string>} env
 * @returns {Promise<{ block: string, sessionId: string, windowId: string | null } | null>}
 */
async function caller(run, env) {
  const block = typeof env.REX_BLOCK === "string" ? env.REX_BLOCK.trim() : "";
  if (block.length === 0) return null;
  const found = await resolveBlock(run, null, block);
  if (!found) return null;
  return { block, sessionId: found.sessionId, windowId: found.windowId };
}

/**
 * The Rex.app that shows the dashboard: the client that holds the dashboard's
 * block, when it is a connected app attached to the dashboard's session. Rex
 * does not report which session an app shows now, so this is the one app a
 * jump may switch.
 *
 * @param {RexRun} run
 * @param {Record<string, string>} env
 * @returns {Promise<{ id: string, label: string | null } | null>}
 */
async function appShowingCaller(run, env) {
  const me = await caller(run, env);
  if (!me) return null;
  const size = await callJson(run, null, ["block", "call", "-b", me.block, "size", "{}"], "rex block size");
  const owner = typeof size?.owner === "string" ? size.owner : null;
  if (!owner) return null;
  const clients = await callJson(run, null, ["api", "call", "client.list", "{}"], "rex client.list");
  const app = connectedApps(clients).find((entry) => entry.id === owner && entry.sessions.includes(me.sessionId));
  return app ? { id: app.id, label: app.label } : null;
}

/**
 * Have `app` carry out one of its actions. The request goes through
 * `client.perform` because that call reports a refusal by code.
 *
 * @param {RexRun} run
 * @param {string | null} host
 * @param {string} app
 * @param {{ action: string, args?: Record<string, unknown> }} request
 * @param {number} timeoutMs
 * @returns {Promise<"done" | "refused">}
 */
async function perform(run, host, app, request, timeoutMs) {
  const res = await run(
    host,
    ["api", "call", "client.perform", JSON.stringify({ client_id: app, ...request, timeout_ms: timeoutMs })],
    timeoutMs + EXEC_GRACE_MS,
  );
  if (res.code === 0) return "done";
  if (`${res.stderr ?? ""}\n${res.stdout ?? ""}`.includes("code=refused")) return "refused";
  throw new Error(detail(res));
}

/**
 * Ask `app` to show a session, at a tab when one is given.
 *
 * @param {RexRun} run
 * @param {string | null} host
 * @param {string} app
 * @param {RexTarget} target
 * @param {number} timeoutMs
 * @returns {Promise<"shown" | "refused">}
 */
async function askAppToShow(run, host, app, target, timeoutMs) {
  const args = {
    session_id: target.sessionId,
    ...(target.windowId ? { window_id: target.windowId } : {}),
  };
  const outcome = await perform(run, host, app, { action: "session.select", args }, timeoutMs);
  return outcome === "done" ? "shown" : "refused";
}

/**
 * @param {RexRun} run
 * @param {string | null} host
 * @param {RexTarget} target
 * @returns {Promise<void>}
 */
async function focusTarget(run, host, target) {
  const args = target.blockId
    ? ["block", "focus", "-s", target.sessionId, target.blockId]
    : target.windowId
      ? ["window", "focus", "-s", target.sessionId, target.windowId]
      : null;
  if (!args) return;
  const res = await run(host, args);
  if (res.code !== 0) throw new Error(`rex focus failed: ${detail(res)}`);
}

/**
 * Show a Rex pane to the user and give it the keyboard.
 *
 * A local pane goes through the app that shows the dashboard. That app is
 * asked to show the pane's tab, then the pane is focused. A refusal (Remote
 * Control off) fails, so the dashboard stays open with the fix in its footer.
 * With no such app, or one that does not answer in time, the driver's own
 * focus runs. A pane on another Rex server goes through the app connected to
 * that server: the one with the label of the app showing the dashboard, else
 * the only one.
 *
 * With `peek`, a pane in the dashboard's own tab is already on screen, so
 * nothing moves and the dashboard keeps the keyboard.
 *
 * Resolves to the pane and the app that showed it, or `null` when no app is
 * known to show it, as after the driver's own focus.
 *
 * @param {Context} context
 * @param {LaneDriver} driver
 * @param {string} session
 * @param {{ peek?: boolean }} [opts]
 * @returns {Promise<ShownPane | null>}
 */
export async function showRexPane(context, driver, session, opts = {}) {
  const ref = decodeRef(session);
  const run = rexRunner(context);
  const target = await locate(run, ref);

  const layer = Boolean(context.env.LANE_REX_ORIGIN_BLOCK);
  let sameTab = false;
  if ((layer || opts.peek) && ref.host === null && target.windowId) {
    const me = await caller(run, context.env).catch(() => null);
    sameTab = me?.windowId === target.windowId;
    if (opts.peek && sameTab) return null;
  }
  if (opts.peek && layer) {
    throw new Error("Peek only works in this tab. Press Enter to jump instead.");
  }

  /** @type {{ id: string, label: string | null } | null} */
  let localApp = null;
  try {
    localApp = await appShowingCaller(run, context.env);
  } catch {
    localApp = null;
  }

  /** @param {string} app @returns {ShownPane | null} */
  const shownBy = (app) =>
    target.blockId ? { host: ref.host, app, sessionId: target.sessionId, blockId: target.blockId } : null;

  if (ref.host !== null) {
    const clients = await callJson(run, ref.host, ["api", "call", "client.list", "{}"], "rex client.list");
    const app = pickApp(clients, localApp?.label ?? null, ref.host);
    /** @type {"shown" | "refused"} */
    let outcome;
    try {
      outcome = await askAppToShow(run, ref.host, app, target, REMOTE_SELECT_TIMEOUT_MS);
    } catch (err) {
      throw new Error(`Rex.app did not show the session: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (outcome === "refused") throw new Error(REFUSED_MESSAGE);
    await focusTarget(run, ref.host, target);
    return shownBy(app);
  }

  /** @type {"shown" | "refused" | "noApp"} */
  let outcome = "noApp";
  if (localApp) {
    try {
      outcome = await askAppToShow(run, null, localApp.id, target, APP_SELECT_TIMEOUT_MS);
    } catch {
      outcome = "noApp";
    }
  }
  if (outcome === "refused" && !(layer && sameTab)) throw new Error(REFUSED_MESSAGE);
  if (layer && !sameTab && localApp && outcome === "noApp") {
    throw new Error("Rex.app did not answer. Retry the jump from this tab.");
  }
  if (outcome === "shown" || (layer && sameTab)) {
    await focusTarget(run, null, target);
    return outcome === "shown" && localApp ? shownBy(localApp.id) : null;
  }
  await driver.focus(session);
  return null;
}

/**
 * Scroll the pane `showRexPane` showed so that the row `fromEnd` rows from the
 * end of its scrollback (the last row is 1) is at its top. The app that showed
 * the pane scrolls the pane it has focused; nothing is typed into it.
 *
 * @param {Context} context
 * @param {ShownPane} shown
 * @param {number} fromEnd
 * @returns {Promise<void>}
 */
export async function scrollRexPane(context, shown, fromEnd) {
  const run = rexRunner(context);
  const size = await callJson(
    run,
    shown.host,
    ["block", "call", "-s", shown.sessionId, "-b", shown.blockId, "size", "{}"],
    "rex block size",
  );
  if (!Number.isInteger(size?.rows) || size.rows < 1) throw new Error("rex block size gave no pane height");

  const up = fromEnd - size.rows;
  const requests = [
    { action: "client.scroll.bottom" },
    ...(up > 0 ? [{ action: "client.scroll.lines", args: { count: -up } }] : []),
  ];
  const timeoutMs = shown.host === null ? APP_SELECT_TIMEOUT_MS : REMOTE_SELECT_TIMEOUT_MS;
  for (const request of requests) {
    if ((await perform(run, shown.host, shown.app, request, timeoutMs)) === "refused") {
      throw new Error(REFUSED_MESSAGE);
    }
  }
}
