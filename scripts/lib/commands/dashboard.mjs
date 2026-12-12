import { UsageError } from "../cli.mjs";
import { observeDashboard } from "../dashboard-observe.mjs";
import { scanDashboard, SCAN_TIMEOUT_MS } from "../dashboard-scan.mjs";
import { formatDashboard } from "../dashboard-table.mjs";
import { detectMux, MUX_IDS } from "../drivers/select.mjs";
import { listPointers, projectOf } from "../lanes.mjs";
import { REMOTE_MUXES } from "./remote.mjs";
import { classifyWorktree, DEFAULT_MIN_AGE_SECS } from "./worktrees.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../dashboard-table.mjs").DashboardRow} DashboardRow
 * @typedef {Awaited<ReturnType<typeof listPointers>>} Pointers
 */

/**
 * @template T
 * @param {Promise<T>} task
 * @param {number} ms
 */
async function bounded(task, ms) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** @param {Config} config */
function settings(config) {
  return {
    mainBranch: config.main_branch?.trim(),
    minAgeSecs: config.cleanup?.min_age_secs ?? DEFAULT_MIN_AGE_SECS,
  };
}

/**
 * @param {Context} context
 * @param {Config} config
 * @param {Pointers} pointers
 */
async function scanOptions(context, config, pointers) {
  const roots = new Map();
  for (const p of pointers) {
    const dir = p.controllerRoot || (p.host === "local" && p.worktree);
    if (typeof dir === "string") roots.set(p.project, dir);
  }
  const current = config.location && await projectOf(context.local, context.cwd).catch(() => null);
  const defaults = settings(current ? await context.config({ cwd: context.dirs.config }) : config);
  const overrides = await Promise.all([...roots].map(async ([project, cwd]) => {
    try {
      return [project, settings(await context.config({ cwd }))];
    } catch (err) {
      context.stderr.write(`Warning: cannot read settings for ${project} (${err.message})\n`);
      return [project, { minAgeSecs: null }];
    }
  }));
  if (current) overrides.push([current, settings(config)]);
  return { defaults, overrides };
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {Config} config
 * @param {Pointers} pointers
 * @param {string | undefined} mux
 * @param {Awaited<ReturnType<typeof scanOptions>>} options
 */
async function scanHost(context, host, config, pointers, mux, options) {
  const here = pointers.filter(p => p.host === host);
  const roots = here.map(p => p.worktree);
  const forgotten = here.filter(p => p.forgotten).map(p => [p.worktree, p.project, p.handle]);
  if (host === "local") {
    for (const p of pointers) {
      if (typeof p.controllerRoot === "string") roots.push(p.controllerRoot);
    }
    return scanDashboard(context.local, { ...options, cwd: context.cwd, roots, forgotten });
  }
  const entry = config.hosts?.[host];
  if (!mux) {
    const configured = REMOTE_MUXES.filter(id => entry?.[id]);
    try {
      const detected = detectMux(context.env);
      if (configured.includes(detected)) mux = detected;
    } catch {}
    mux ??= configured[0] ?? here[0]?.mux;
  }
  const io = await context.ioFor(host, mux);
  return scanDashboard(io, { ...options, projects: entry?.projects, roots, forgotten });
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {Awaited<ReturnType<typeof scanDashboard>>["entries"]} entries
 * @param {Set<string>} unreachable
 * @returns {Promise<DashboardRow[]>}
 */
async function rowsForHost(context, host, entries, unreachable) {
  /** @type {Map<string, Lane[]>} */
  const groups = new Map();
  for (const { lane, forgotten, corrupt } of entries) {
    if (!lane || lane.host !== host || forgotten || corrupt) continue;
    const group = lane.session === null && !lane.extraWindows?.length ? "headless" : lane.mux;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(lane);
  }
  const observations = new Map();
  await Promise.all([...groups.values()].map(async lanes => {
    try {
      const observed = await bounded(observeDashboard(context, lanes, unreachable), 10_000);
      for (const [lane, seen] of observed) observations.set(lane, seen);
    } catch {
      unreachable.add(host);
    }
  }));
  const now = Math.floor(context.now().getTime() / 1000);
  return entries.map(entry => {
    const { lane, project, path, branch, merged, clean, tipTime, main, kept, corrupt } = entry;
    const record = !lane ? "untracked" : lane.host !== host ? "foreign" : entry.forgotten ? "forgotten" : "lane";
    const seen = observations.get(lane);
    const ageSecs = tipTime === null ? null : Math.max(0, now - tipTime);
    const window = seen ? seen.window : (lane || corrupt ? null : false);
    const { eligible } = classifyWorktree({
      isMain: main, isDefaultBranch: entry.isDefaultBranch, corrupt, ownership: record, lane,
      mergeState: merged ?? "unmerged", clean: clean === true, ageSecs, kept,
      agentRunning: lane !== null && seen?.agentRunning !== false,
    }, { minAgeSecs: entry.minAgeSecs, lanesOnly: false });
    return {
      host, project, handle: lane?.handle ?? null, path, branch, merged, clean, age_secs: ageSecs,
      window, status: seen?.status ?? "-", record, main, kept,
      stale: eligible && branch !== null && window === false && entry.minAgeSecs !== null,
    };
  }).sort((a, b) =>
    a.project.localeCompare(b.project) || Number(b.main) - Number(a.main) || a.path.localeCompare(b.path)
  );
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "dashboard",
  aliases: [],
  summary: "Show worktrees and lane activity across projects and hosts.",
  flags: [
    { long: "json", summary: "Print the snapshot as JSON" },
    { long: "mux", value: "MUX", summary: "Multiplexer to use when contacting other hosts" },
  ],
  positionals: [],
  subcommands: [],
  async run(context, args) {
    const mux = typeof args.mux === "string" ? args.mux : undefined;
    if (mux !== undefined && !MUX_IDS.includes(mux)) {
      throw new UsageError(`unknown multiplexer "${mux}"`);
    }
    const [config, pointers] = await Promise.all([context.config(), listPointers(context)]);
    const options = await scanOptions(context, config, pointers);
    const hosts = new Set([...Object.keys(config.hosts ?? {}), ...pointers.map(p => p.host)]);
    hosts.delete("local");
    const unreachable = new Set();
    const results = await Promise.all(["local", ...[...hosts].sort()].map(async host => {
      try {
        const scan = scanHost(context, host, config, pointers, mux, options);
        const { entries, warnings } = await bounded(scan, SCAN_TIMEOUT_MS);
        for (const warning of warnings) context.stderr.write(`Warning: ${host}: ${warning}\n`);
        return await rowsForHost(context, host, entries, unreachable);
      } catch (err) {
        unreachable.add(host);
        context.stderr.write(`Warning: cannot scan '${host}' (${err.message})\n`);
        return [];
      }
    }));
    const snapshot = { worktrees: results.flat(), unreachable: [...unreachable].sort() };
    if (snapshot.unreachable.length) {
      context.stderr.write(`Warning: unreachable hosts or drivers: ${snapshot.unreachable.join(", ")}\n`);
    }
    context.stdout.write(args.json ? JSON.stringify(snapshot, null, 2) + "\n" : formatDashboard(snapshot.worktrees));
    return 0;
  },
};
