import { sessionRefsFor } from "./commands/list.mjs";
import { observeLanes } from "./commands/status.mjs";
import { laneStatus } from "./status.mjs";

/**
 * @typedef {import("./types.mjs").Context} Context
 * @typedef {import("./types.mjs").Lane} Lane
 * @typedef {Lane & { session: string }} LaneSession one of a lane's windows, probed as its session
 * @typedef {{
 *   window: boolean | null,
 *   status: "working" | "waiting" | "done" | "stalled" | "-",
 *   agentRunning: boolean | null,
 * }} DashboardObservation
 */

/**
 * Probe each lane's windows and their agents. A lane's windows are its primary
 * session plus every extra window from `lane open --new`, so a lane whose
 * primary is gone still reads as open while an extra survives. `null` means a
 * probe failed and no window answered, so the answer is unknown: an
 * unreachable host never reads as a closed window or a stopped agent. A
 * headless lane has no window, so it is not probed and both are `false`.
 *
 * @param {Context} context
 * @param {Lane[]} lanes
 * @param {Set<string>} unreachable receives the host of every failed probe
 * @returns {Promise<Map<Lane, DashboardObservation>>}
 */
export async function observeDashboard(context, lanes, unreachable) {
  /** @type {Map<Lane, LaneSession[]>} primary first, then the extras */
  const sessionsOf = new Map(
    lanes.map((lane) => [lane, sessionRefsFor(lane).map((session) => ({ ...lane, session }))]),
  );
  const sessions = [...sessionsOf.values()].flat();

  /** @type {Set<string>} */
  const agentsDown = new Set();
  const [windows, agents] = await Promise.all([
    probeWindows(context, sessions, unreachable),
    observeLanes(context, sessions, agentsDown),
  ]);
  for (const host of agentsDown) unreachable.add(host);

  const now = context.now();
  /** @type {Map<Lane, DashboardObservation>} */
  const observed = new Map();
  for (const [lane, own] of sessionsOf) {
    const open = own.map((session) => windows.get(session) ?? null);
    const running = own.find((session) => agents.has(session));
    const seen = running && agents.get(running);
    // The launch record describes the primary's agent, so an extra never reads as stalled.
    const launch = running?.session === lane.session ? lane.launch : null;
    observed.set(lane, {
      window: open.includes(true) ? true : open.includes(null) ? null : false,
      status: (seen && laneStatus(seen, launch, now)) || "-",
      agentRunning: seen ? true : own.length > 0 && agentsDown.has(lane.host) ? null : false,
    });
  }
  return observed;
}

/**
 * @param {Context} context
 * @param {LaneSession[]} sessions
 * @param {Set<string>} unreachable
 * @returns {Promise<Map<LaneSession, boolean | null>>}
 */
async function probeWindows(context, sessions, unreachable) {
  /** @type {Map<LaneSession, boolean | null>} */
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
