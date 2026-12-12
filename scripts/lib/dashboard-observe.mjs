import { sessionRefsFor } from "./commands/list.mjs";
import { observeLanes } from "./commands/status.mjs";
import { laneStatus } from "./status.mjs";

/**
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {Lane & { session: string }} LaneSession
 * @typedef {boolean | null} ProbeResult
 * @typedef {{
 *   window: ProbeResult,
 *   status: "working" | "waiting" | "done" | "stalled" | "-",
 *   agentRunning: ProbeResult,
 * }} DashboardObservation
 * @typedef {{
 *   session: string,
 *   open: ProbeResult,
 *   seen: import("./types.mjs").AgentObservation | null,
 * }} SessionObservation one window of a lane, and the agent seen in it
 */

/**
 * @param {Context} context
 * @param {Lane[]} lanes
 * @param {Set<string>} unreachable
 * @param {Map<Lane, SessionObservation[]>} [sessionsSeen] filled with each lane's windows, primary first
 * @returns {Promise<Map<Lane, DashboardObservation>>}
 */
export async function observeDashboard(context, lanes, unreachable, sessionsSeen) {
  /** @type {Map<Lane, LaneSession[]>} */
  const sessionsOf = new Map(
    lanes.map((lane) => [lane, sessionRefsFor(lane).map((session) => ({ ...lane, session }))]),
  );
  const sessions = [...sessionsOf.values()].flat();

  /** @type {Set<string>} */
  const agentsDown = new Set();
  const [windows, agents] = await Promise.all([
    probeWindows(context, sessions, unreachable),
    observeLanes(context, sessions, agentsDown, { names: true }),
  ]);
  for (const host of agentsDown) unreachable.add(host);

  const now = context.now();
  /** @type {Map<Lane, DashboardObservation>} */
  const observed = new Map();
  for (const [lane, own] of sessionsOf) {
    const open = own.map((session) => windows.get(session) ?? null);
    const running = own.find((session) => agents.has(session));
    const seen = running && agents.get(running);
    const primaryLaunch = running?.session === lane.session ? lane.launch : null;
    sessionsSeen?.set(lane, own.map((session, index) => ({
      session: session.session, open: open[index], seen: agents.get(session) ?? null,
    })));
    observed.set(lane, {
      window: open.includes(true) ? true : open.includes(null) ? null : false,
      status: (seen && laneStatus(seen, primaryLaunch, now)) || "-",
      agentRunning: seen ? true : own.length > 0 && agentsDown.has(lane.host) ? null : false,
    });
  }
  return observed;
}

/**
 * @param {Context} context
 * @param {LaneSession[]} sessions
 * @param {Set<string>} unreachable
 * @returns {Promise<Map<LaneSession, ProbeResult>>}
 */
async function probeWindows(context, sessions, unreachable) {
  /** @type {Map<LaneSession, ProbeResult>} */
  const windows = new Map();
  /** @type {Set<string>} */
  const down = new Set();
  for (const session of sessions) {
    const target = `${session.mux}\0${session.host}`;
    if (down.has(target)) {
      windows.set(session, null);
      continue;
    }
    try {
      const driver = await context.driverFor(session.mux);
      windows.set(session, await driver.alive(session.session));
    } catch {
      down.add(target);
      unreachable.add(session.host);
      windows.set(session, null);
    }
  }
  return windows;
}
