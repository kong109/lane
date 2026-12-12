import { describe, expect, test } from "bun:test";
import { observeDashboard } from "../scripts/lib/dashboard-observe.mjs";

const NOW = new Date("2026-01-01T00:10:00.000Z");

function seen(state, changedAt = "2026-01-01T00:09:00.000Z") {
  return { state, changedAt, activeAt: changedAt, now: NOW.toISOString() };
}

function lane(handle, extra = {}) {
  return { handle, mux: "rex", host: "local", session: `s-${handle}`, launch: null, ...extra };
}

/** A driver whose answers come from two tables keyed by session; an Error entry throws. */
function fakeDriver({ alive = {}, status = {}, batch = false }) {
  const answer = (table, session, missing) => {
    const value = Object.hasOwn(table, session) ? table[session] : missing;
    if (value instanceof Error) throw value;
    return value;
  };
  const driver = {
    aliveCalls: [],
    statusCalls: [],
    async alive(session) {
      driver.aliveCalls.push(session);
      return answer(alive, session, false);
    },
    async status(session) {
      driver.statusCalls.push(session);
      return answer(status, session, null);
    },
  };
  if (batch) {
    driver.statusMany = async (sessions) => new Map(sessions.map((s) => [s, answer(status, s, null)]));
  }
  return driver;
}

function contextOf(drivers) {
  return {
    now: () => NOW,
    driverFor: async (mux) => {
      if (!drivers[mux]) throw new Error(`no driver for ${mux}`);
      return drivers[mux];
    },
  };
}

describe("observeDashboard", () => {
  test("reports the window and the agent separately", async () => {
    const working = lane("working");
    const idle = lane("idle");
    const shell = lane("shell");
    const closed = lane("closed");
    const driver = fakeDriver({
      alive: { "s-working": true, "s-idle": true, "s-shell": true },
      status: { "s-working": seen("working"), "s-idle": seen("unknown", null) },
    });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: driver }), [working, idle, shell, closed], unreachable);

    expect(observed.get(working)).toEqual({ window: true, status: "working", agentRunning: true });
    expect(observed.get(idle)).toEqual({ window: true, status: "-", agentRunning: true });
    expect(observed.get(shell)).toEqual({ window: true, status: "-", agentRunning: false });
    expect(observed.get(closed)).toEqual({ window: false, status: "-", agentRunning: false });
    expect(unreachable.size).toBe(0);
  });

  test("marks a prompted lane with no first hook as stalled", async () => {
    const stuck = lane("stuck", { launch: { at: "2026-01-01T00:00:00.000Z", prompted: true } });
    const driver = fakeDriver({ alive: { "s-stuck": true }, status: { "s-stuck": seen("unknown", null) }, batch: true });

    const observed = await observeDashboard(contextOf({ rex: driver }), [stuck], new Set());

    expect(observed.get(stuck)).toEqual({ window: true, status: "stalled", agentRunning: true });
  });

  test("reports an extra window that outlives the primary", async () => {
    const extra = lane("extra", { extraWindows: ["s-extra-2", "s-extra-3"] });
    const driver = fakeDriver({
      alive: { "s-extra-3": true },
      status: { "s-extra-3": seen("working") },
    });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: driver }), [extra], unreachable);

    expect(observed.get(extra)).toEqual({ window: true, status: "working", agentRunning: true });
    expect(driver.aliveCalls).toEqual(["s-extra", "s-extra-2", "s-extra-3"]);
    expect(unreachable.size).toBe(0);
  });

  test("prefers the primary's agent status over an extra's", async () => {
    const both = lane("both", { extraWindows: ["s-both-2"] });
    const driver = fakeDriver({
      alive: { "s-both": true, "s-both-2": true },
      status: { "s-both": seen("blocked"), "s-both-2": seen("working") },
      batch: true,
    });

    const observed = await observeDashboard(contextOf({ rex: driver }), [both], new Set());

    expect(observed.get(both)).toEqual({ window: true, status: "waiting", agentRunning: true });
  });

  test("does not apply the primary's launch to an extra", async () => {
    const prompted = lane("prompted", {
      launch: { at: "2026-01-01T00:00:00.000Z", prompted: true },
      extraWindows: ["s-prompted-2"],
    });
    const driver = fakeDriver({ alive: { "s-prompted-2": true }, status: { "s-prompted-2": seen("unknown", null) } });

    const observed = await observeDashboard(contextOf({ rex: driver }), [prompted], new Set());

    expect(observed.get(prompted)).toEqual({ window: true, status: "-", agentRunning: true });
  });

  test("leaves a headless lane unprobed", async () => {
    const headless = lane("headless", { session: null });
    const flagged = lane("flagged", { headless: true, extraWindows: ["s-flagged-2"] });
    const driver = fakeDriver({
      alive: { "s-flagged": true, "s-flagged-2": true },
      status: { "s-flagged": seen("working"), "s-flagged-2": seen("working") },
    });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: driver }), [headless, flagged], unreachable);

    expect(observed.get(headless)).toEqual({ window: false, status: "-", agentRunning: false });
    expect(observed.get(flagged)).toEqual({ window: false, status: "-", agentRunning: false });
    expect(driver.aliveCalls).toEqual([]);
    expect(driver.statusCalls).toEqual([]);
    expect(unreachable.size).toBe(0);
  });

  test("reports an unreachable host as unknown and leaves other hosts alone", async () => {
    const down = new Error("ssh: connect timed out");
    const far = lane("far", { host: "far" });
    const farHeadless = lane("far-headless", { host: "far", session: null });
    const near = lane("near");
    const driver = fakeDriver({
      alive: { "s-far": down, "s-near": true },
      status: { "s-far": down, "s-near": seen("blocked") },
    });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: driver }), [far, farHeadless, near], unreachable);

    expect(observed.get(far)).toEqual({ window: null, status: "-", agentRunning: null });
    expect(observed.get(farHeadless)).toEqual({ window: false, status: "-", agentRunning: false });
    expect(observed.get(near)).toEqual({ window: true, status: "waiting", agentRunning: true });
    expect([...unreachable]).toEqual(["far"]);
  });

  test("keeps the window answer when only the agent probe fails", async () => {
    const open = lane("open", { host: "far" });
    const driver = fakeDriver({ alive: { "s-open": true }, status: { "s-open": new Error("status failed") }, batch: true });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: driver }), [open], unreachable);

    expect(observed.get(open)).toEqual({ window: true, status: "-", agentRunning: null });
    expect([...unreachable]).toEqual(["far"]);
  });

  test("keeps a window open when another of the lane's windows cannot be probed", async () => {
    const open = lane("open", { host: "far", extraWindows: ["s-open-2"] });
    const unknown = lane("unknown", { mux: "tmux", host: "gone", extraWindows: ["s-unknown-2"] });
    const far = fakeDriver({ alive: { "s-open": true, "s-open-2": new Error("down") }, status: { "s-open": seen("done") } });
    const gone = fakeDriver({
      alive: { "s-unknown": new Error("down") },
      status: { "s-unknown": new Error("down") },
    });
    const unreachable = new Set();

    const observed = await observeDashboard(contextOf({ rex: far, tmux: gone }), [open, unknown], unreachable);

    expect(observed.get(open)).toEqual({ window: true, status: "done", agentRunning: true });
    expect(observed.get(unknown)).toEqual({ window: null, status: "-", agentRunning: null });
    expect([...unreachable].sort()).toEqual(["far", "gone"]);
  });

  test("stops probing windows on a host after its first failure", async () => {
    const first = lane("first", { host: "far" });
    const second = lane("second", { host: "far" });
    const driver = fakeDriver({ alive: { "s-first": new Error("down"), "s-second": true } });

    const observed = await observeDashboard(contextOf({ rex: driver }), [first, second], new Set());

    expect(observed.get(second)?.window).toBeNull();
    expect(driver.aliveCalls).toEqual(["s-first"]);
  });
});
