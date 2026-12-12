import { stripVTControlCharacters } from "node:util";
import { REMOTE_MUXES } from "../commands/remote.mjs";
import { classifyWorktree, DEFAULT_MIN_AGE_SECS } from "../commands/worktrees.mjs";
import { observeDashboard } from "../dashboard-observe.mjs";
import { scanDashboard, SCAN_TIMEOUT_MS } from "../dashboard-scan.mjs";
import { detectMux } from "../drivers/select.mjs";
import { normalizeGitPath } from "../git.mjs";
import { listPointers, projectOf } from "../lanes.mjs";
import { laneStatus } from "../status.mjs";

/**
 * @typedef {import("../types.mjs").AgentObservation} AgentObservation
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Config} Config
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../dashboard-table.mjs").DashboardRow} DashboardRow
 * @typedef {import("../dashboard-observe.mjs").SessionObservation} SessionObservation
 * @typedef {Awaited<ReturnType<typeof listPointers>>} Pointers
 * @typedef {Awaited<ReturnType<typeof scanDashboard>>["entries"][number]} ScanEntry
 * @typedef {(text: string) => void} Warn receives one warning, without a prefix or a newline
 */

/**
 * One line of the interactive dashboard: a worktree, or one agent session.
 *
 * @typedef {DashboardRow & {
 *   id: string,
 *   lane: Lane | null,
 *   mux: string | null,
 *   session: string | null,
 *   cwd: string | null,
 *   title: string,
 *   elapsed: number | null,
 *   kind: string | null,
 *   current: boolean,
 *   order: number,
 *   base: string | null,
 *   git: { added: number, deleted: number, branchAdded: number, branchDeleted: number, gone: boolean } | null,
 *   pr: { number: number, title: string, url: string, state: "OPEN" | "CLOSED" | "MERGED",
 *     checks: "pending" | "pass" | "fail" | null, issues: string } | null,
 * }} Row
 * @typedef {{ worktrees: Row[], agents: Row[], warnings: string[], unreachable: string[] }} Snapshot
 * @typedef {{ row: DashboardRow, entry: ScanEntry, sessions: SessionObservation[] }} Fact
 * @typedef {{ config: Config, pointers: Pointers, options: Awaited<ReturnType<typeof scanOptions>>, hosts: string[] }} Plan
 * @typedef {(context: Context, rows: Row[], mux: string | undefined, baseByProject: Record<string, string>) => Promise<Row[]>} Enrich
 * @typedef {{
 *   hosts: Map<string, { worktrees: Row[], agents: Row[] }>,
 *   details: Map<string, Partial<Pick<Row, "git" | "base" | "pr">>>,
 *   cwds: Map<string, string[]>,
 * }} Memory what the last refresh found, so the next one neither flickers nor rescans
 */

/** @type {WeakMap<Context, Memory>} */
const memories = new WeakMap();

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

/** @param {unknown} text */
function plain(text) {
  return stripVTControlCharacters(String(text ?? "")).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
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
 * @param {Warn} warn
 */
async function scanOptions(context, config, pointers, warn) {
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
      warn(`cannot read settings for ${project} (${err.message})`);
      return [project, { minAgeSecs: null }];
    }
  }));
  if (current) overrides.push([current, settings(config)]);
  return { defaults, overrides };
}

/**
 * @param {Context} context
 * @param {Warn} warn
 * @returns {Promise<Plan>}
 */
async function prepare(context, warn) {
  const [config, pointers] = await Promise.all([context.config(), listPointers(context)]);
  const options = await scanOptions(context, config, pointers, warn);
  const remote = new Set([...Object.keys(config.hosts ?? {}), ...pointers.map(p => p.host)]);
  remote.delete("local");
  return { config, pointers, options, hosts: ["local", ...[...remote].sort()] };
}

/**
 * Scan one host. `only` limits the scan to those directories, each of which may or may not be in a repository.
 *
 * @param {Context} context
 * @param {string} host
 * @param {Plan} plan
 * @param {string | undefined} mux
 * @param {{ maybe?: string[], only?: boolean }} [extra]
 */
async function scanHost(context, host, { config, pointers, options }, mux, { maybe = [], only = false } = {}) {
  const here = pointers.filter(p => p.host === host);
  const roots = only ? [] : here.map(p => p.worktree);
  const forgotten = here.filter(p => p.forgotten).map(p => [p.worktree, p.project, p.handle]);
  if (host === "local") {
    for (const p of only ? [] : pointers) {
      if (typeof p.controllerRoot === "string") roots.push(p.controllerRoot);
    }
    const cwd = only ? undefined : context.cwd;
    return scanDashboard(context.local, { ...options, cwd, isLocal: true, roots, maybe, forgotten });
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
  return scanDashboard(io, { ...options, projects: only ? undefined : entry?.projects, roots, maybe, forgotten });
}

/**
 * @param {Fact} a
 * @param {Fact} b
 */
function byProjectThenPath(a, b) {
  return a.row.project.localeCompare(b.row.project) || Number(b.row.main) - Number(a.row.main) ||
    a.row.path.localeCompare(b.row.path);
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {ScanEntry[]} entries
 * @param {Set<string>} unreachable
 * @returns {Promise<Fact[]>}
 */
async function observeHost(context, host, entries, unreachable) {
  /** @type {Map<string, Lane[]>} */
  const groups = new Map();
  for (const { lane, forgotten, corrupt } of entries) {
    if (!lane || lane.host !== host || forgotten || corrupt) continue;
    const group = lane.session === null && !lane.extraWindows?.length ? "headless" : lane.mux;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(lane);
  }
  const observations = new Map();
  /** @type {Map<Lane, SessionObservation[]>} */
  const sessions = new Map();
  await Promise.all([...groups.values()].map(async lanes => {
    try {
      const observed = await bounded(observeDashboard(context, lanes, unreachable, sessions), 10_000);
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
    /** @type {DashboardRow} */
    const row = {
      host, project, handle: lane?.handle ?? null, path, branch, merged, clean, age_secs: ageSecs,
      window, status: seen?.status ?? "-", record, main, kept,
      stale: eligible && branch !== null && window === false && entry.minAgeSecs !== null,
    };
    return { row, entry, sessions: (observations.has(lane) && sessions.get(lane)) || [] };
  }).sort(byProjectThenPath);
}

/**
 * The worktrees of every project and host, as `lane dashboard --json` prints them.
 *
 * @param {Context} context
 * @param {string | undefined} mux
 * @param {Warn} warn
 * @returns {Promise<{ worktrees: DashboardRow[], unreachable: string[] }>}
 */
export async function collectWorktrees(context, mux, warn) {
  const plan = await prepare(context, warn);
  const unreachable = new Set();
  const results = await Promise.all(plan.hosts.map(async host => {
    try {
      const { entries, warnings } = await bounded(scanHost(context, host, plan, mux), SCAN_TIMEOUT_MS);
      for (const warning of warnings) warn(`${host}: ${warning}`);
      return (await observeHost(context, host, entries, unreachable)).map(fact => fact.row);
    } catch (err) {
      unreachable.add(host);
      warn(`cannot scan '${host}' (${err.message})`);
      return [];
    }
  }));
  return { worktrees: results.flat(), unreachable: [...unreachable].sort() };
}

/**
 * @param {AgentObservation} seen
 * @param {Lane["launch"]} launch
 * @param {Date} now
 * @returns {number | null}
 */
function elapsedSecs(seen, launch, now) {
  const since = seen.changedAt === null ? Date.parse(launch?.at ?? "") : Date.parse(seen.changedAt);
  const until = seen.changedAt === null ? now.getTime() : Date.parse(seen.now);
  return Number.isFinite(since) && Number.isFinite(until) ? Math.max(0, Math.floor((until - since) / 1000)) : null;
}

/**
 * @param {string} path a worktree
 * @param {string | null} cwd
 */
function holds(path, cwd) {
  const dir = normalizeGitPath(cwd ?? "");
  return dir === path || dir.startsWith(`${path}/`);
}

/**
 * @param {Row[]} rows
 * @param {string | null} cwd
 * @returns {number} the index of the innermost worktree that holds `cwd`, or -1
 */
function holderIndex(rows, cwd) {
  let best = -1;
  rows.forEach((row, index) => {
    if (holds(row.path, cwd) && (best < 0 || row.path.length > rows[best].path.length)) best = index;
  });
  return best;
}

/**
 * @typedef {typeof import("./data-rex.mjs")} Rex
 * @typedef {import("./data-rex.mjs").RexAgent} RexAgent
 * @typedef {import("./data-rex.mjs").RexBlock} RexBlock
 * @typedef {{ now: Date, rex: Rex, current: (mux: string, session: string) => boolean }} Sight
 */

/**
 * @param {Row} owner the worktree the agent works in
 * @param {{ id: string, lane: Lane | null, mux: string, session: string, seen: AgentObservation,
 *   open: boolean | null, launch: Lane["launch"], order: number, kind: string | null }} agent
 * @param {Sight} sight
 * @returns {Row}
 */
function agentRow(owner, { id, lane, mux, session, seen, open, launch, order, kind }, sight) {
  return {
    ...owner,
    handle: lane?.handle ?? null, window: open, status: laneStatus(seen, launch, sight.now) || "-", stale: false,
    id, lane, mux, session, title: plain(seen.title), elapsed: elapsedSecs(seen, launch, sight.now), kind,
    current: sight.current(mux, session), order,
  };
}

/**
 * @param {string} host
 * @param {Fact[]} facts
 * @param {RexAgent[]} found agents Rex reports that no lane's own pane accounts for
 * @param {RexBlock[]} blocks
 * @param {Sight} sight
 * @returns {{ worktrees: Row[], agents: Row[] }}
 */
function buildRows(host, facts, found, blocks, sight) {
  /** @type {(lane: Lane | null, seen: AgentObservation | null | undefined) => string | null} */
  const kindOf = (lane, seen) => sight.rex.knownKind([seen?.app, lane?.agent]) ?? lane?.agent ?? seen?.app ?? null;
  const orders = new Map(blocks.map(block => [block.blockId, block.order]));
  /** @type {Row[]} */
  const agents = [];
  const worktrees = facts.map(({ row, entry, sessions }) => {
    const lane = row.record === "lane" ? entry.lane : null;
    const live = sessions.find(s => s.seen) ?? sessions.find(s => s.open) ?? null;
    /** @type {Row} */
    const worktree = {
      ...row,
      id: `w:${host}:${row.path}`, lane, mux: lane?.mux ?? null, session: live?.session ?? lane?.session ?? null,
      cwd: null, title: "", elapsed: null, kind: kindOf(lane, live?.seen),
      current: lane !== null && sessions.some(s => sight.current(lane.mux, s.session)),
      order: 0, base: lane?.base ?? null, git: null, pr: null,
    };
    for (const { session, open, seen } of lane ? sessions : []) {
      if (!seen) continue;
      const block = lane.mux === "rex" ? sight.rex.rexTarget(session)?.blockId : null;
      agents.push(agentRow(worktree, {
        id: `a:${host}:${block ?? session}`, lane, mux: lane.mux, session, seen, open,
        launch: session === lane.session ? lane.launch : null,
        order: orders.get(block) ?? Number.MAX_SAFE_INTEGER, kind: kindOf(lane, seen),
      }, sight));
    }
    const first = agents.find(agent => agent.lane === lane && agent.session === worktree.session);
    return lane && first ? { ...worktree, title: first.title, elapsed: first.elapsed } : worktree;
  });

  const targets = worktrees.filter(row => row.lane?.mux === "rex").map(row => ({
    row, refs: [row.lane.session, ...(row.lane.extraWindows ?? [])].map(ref => sight.rex.rexTarget(ref)).filter(Boolean),
  }));
  for (const agent of found) {
    const lane = targets.find(({ refs }) => refs.some(ref => sight.rex.covers(ref, agent)))?.row.lane ?? null;
    const index = lane ? worktrees.findIndex(row => row.lane === lane) : holderIndex(worktrees, agent.cwd);
    /** @type {Row} */
    const owner = worktrees[index] ?? {
      host, project: agent.cwd?.split(/[\\/]/).filter(Boolean).pop() ?? "-", handle: null,
      path: normalizeGitPath(agent.cwd ?? ""), branch: null, merged: null, clean: null, age_secs: null,
      window: true, status: "-", record: "untracked", main: false, kept: false, stale: false,
      cwd: null, base: null, git: null, pr: null,
    };
    const row = agentRow(owner, {
      id: `a:${host}:${agent.blockId}`, lane, mux: "rex", session: agent.session, seen: agent.seen, open: true,
      launch: null, order: agent.order, kind: agent.kind,
    }, sight);
    agents.push(row);
    // A worktree with no window of its own takes its activity from the agent found working in it.
    if (index >= 0 && owner.session === null && owner.status === "-") {
      const { mux, session, status, title, elapsed, kind, current } = row;
      worktrees[index] = { ...owner, mux, session, status, title, elapsed, kind, current, window: true, stale: false };
    }
  }
  return { worktrees, agents };
}

/**
 * Where lane commands for a row run on this machine: its controller checkout.
 *
 * @param {Pointers} pointers
 * @param {Row[]} worktrees
 * @returns {(row: Row) => string | null}
 */
function controllers(pointers, worktrees) {
  const exact = new Map();
  const projects = new Map();
  for (const p of pointers) {
    const root = typeof p.controllerRoot === "string" ? p.controllerRoot : p.host === "local" ? p.worktree : null;
    if (!root) continue;
    exact.set([p.host, p.project, p.handle].join("\0"), root);
    if (!projects.has(p.project)) projects.set(p.project, root);
  }
  for (const row of worktrees) {
    if (row.host === "local" && row.main && !projects.has(row.project)) projects.set(row.project, row.path);
  }
  return row => exact.get([row.host, row.project, row.handle].join("\0")) ??
    (row.host === "local" ? row.path || null : projects.get(row.project) ?? null);
}

/** @param {Row} row */
function detailKey(row) {
  return `${row.host}\0${row.path}`;
}

/**
 * @param {Plan} plan
 * @param {Memory} memory
 * @param {string[]} warnings
 * @param {Set<string>} unreachable
 * @returns {Snapshot}
 */
function assemble(plan, memory, warnings, unreachable) {
  const listed = plan.hosts.map(host => memory.hosts.get(host) ?? { worktrees: [], agents: [] });
  const worktrees = listed.flatMap(rows => rows.worktrees);
  const agents = listed.flatMap(rows => [...rows.agents].sort((a, b) =>
    a.order - b.order || a.project.localeCompare(b.project) || a.id.localeCompare(b.id)
  ));
  const cwdOf = controllers(plan.pointers, worktrees);
  /** @type {(row: Row, order: number) => Row} */
  const finish = (row, order) => ({ ...row, order, cwd: cwdOf(row), ...memory.details.get(detailKey(row)) });
  const down = [...unreachable].sort();
  return {
    worktrees: worktrees.map(finish),
    agents: agents.map(finish),
    warnings: down.length ? [...warnings, `unreachable hosts or drivers: ${down.join(", ")}`] : [...warnings],
    unreachable: down,
  };
}

/**
 * Tell which sessions belong to the multiplexer session this process runs in.
 *
 * @param {Context} context
 * @param {Rex} rex
 * @returns {Promise<Sight["current"]>}
 */
async function currentScope(context, rex) {
  const rexSession = await rex.currentRexSession(context);
  const workspace = context.env?.HERDR_WORKSPACE_ID?.trim();
  const herdr = workspace ? await import("../drivers/herdr.mjs") : null;
  return (mux, session) => {
    try {
      if (mux === "rex" && rexSession) {
        const target = rex.rexTarget(session);
        return target?.host === null && target.sessionId === rexSession;
      }
      if (mux === "herdr" && herdr) {
        const ref = herdr.decodeRef(session);
        return ref.host === null && ref.workspaceId === workspace;
      }
    } catch {}
    return false;
  };
}

/**
 * @param {Config} config
 * @param {string} host
 * @param {string | undefined} mux
 * @returns {string | null | undefined} Rex's name for the host, `null` for this machine, `undefined` to leave Rex alone
 */
function rexHostOf(config, host, mux) {
  if (mux !== undefined && mux !== "rex") return undefined;
  if (host === "local") return null;
  return config.hosts?.[host]?.rex || undefined;
}

/**
 * Like `refresh`, with the Git details source passed in. `enrich` is `null` to leave `git` and `pr` unread.
 *
 * @param {Context} context
 * @param {string | undefined} mux
 * @param {((snapshot: Snapshot) => void) | null | undefined} onSnapshot
 * @param {Record<string, string>} baseByProject
 * @param {{ enrich: Enrich | null }} services
 * @returns {Promise<Snapshot>}
 */
export async function refreshWith(context, mux, onSnapshot, baseByProject, { enrich }) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {Warn} */
  const warn = text => {
    const line = plain(text);
    if (!warnings.includes(line)) warnings.push(line);
  };
  const [plan, rex] = await Promise.all([prepare(context, warn), import("./data-rex.mjs")]);
  /** @type {Sight} */
  const sight = { now: context.now(), rex, current: await currentScope(context, rex) };
  const before = memories.get(context);
  /** @type {Memory} */
  const memory = {
    hosts: new Map(before?.hosts), details: new Map(before?.details), cwds: new Map(before?.cwds),
  };
  const unreachable = new Set();
  const emit = () => {
    const snapshot = assemble(plan, memory, warnings, unreachable);
    onSnapshot?.(snapshot);
    return snapshot;
  };

  /**
   * @param {string} host
   * @param {{ maybe: string[], only?: boolean }} extra
   */
  const scan = async (host, extra) => {
    const { entries, warnings: scanWarnings } = await bounded(scanHost(context, host, plan, mux, extra), SCAN_TIMEOUT_MS);
    for (const warning of scanWarnings) warn(`${host}: ${warning}`);
    return observeHost(context, host, entries, unreachable);
  };

  await Promise.all(plan.hosts.map(async host => {
    const rexHost = rexHostOf(plan.config, host, mux);
    const call = rexHost === undefined ? null : rex.rexCall(context, rexHost);
    /** @type {Error | null} */
    let rexError = null;
    const locating = call ? rex.locateBlocks(call).catch(err => void (rexError = err)) : null;

    const known = memory.cwds.get(host) ?? [];
    /** @type {Fact[] | null} */
    let facts = null;
    try {
      facts = await scan(host, { maybe: known });
    } catch (err) {
      unreachable.add(host);
      warn(`cannot scan '${host}' (${err.message})`);
    }
    // A first refresh paints the worktrees at once. Later ones replace a host's rows only when they are complete.
    if (!before?.hosts.has(host)) {
      memory.hosts.set(host, buildRows(host, facts ?? [], [], [], sight));
      emit();
    }

    const blocks = (await locating) ?? [];
    /** @type {RexAgent[]} */
    let found = [];
    if (blocks.length) {
      const read = new Set((facts ?? []).flatMap(fact => fact.sessions).map(s => rex.rexTarget(s.session)?.blockId));
      const unread = blocks.filter(block => !read.has(block.blockId));
      found = await bounded(rex.probeAgents(call, rexHost, unread, sight.now.getTime()), SCAN_TIMEOUT_MS).catch(err => {
        warn(`${host}: cannot read Rex agents (${err.message})`);
        return [];
      });
      const cwds = [...new Set(found.map(agent => agent.cwd).filter(Boolean))];
      const stray = cwds.filter(cwd => !known.includes(cwd) && !facts?.some(fact => holds(fact.row.path, cwd)));
      if (facts && stray.length) {
        const more = await scan(host, { maybe: stray, only: true }).catch(() => []);
        const paths = new Set(facts.map(fact => fact.row.path));
        facts = [...facts, ...more.filter(fact => !paths.has(fact.row.path))].sort(byProjectThenPath);
      }
      memory.cwds.set(host, cwds);
    } else if (!rexError) {
      memory.cwds.delete(host);
    } else if (facts && (host !== "local" || mux === "rex" || context.env?.REX_BLOCK)) {
      warn(`${host}: cannot list Rex agents (${rexError.message})`);
    }
    memory.hosts.set(host, buildRows(host, facts ?? [], found, blocks, sight));
    const shown = emit();

    if (!enrich) return;
    const paths = new Set();
    const rows = [...shown.worktrees, ...shown.agents].filter(row =>
      row.host === host && !paths.has(row.path) && paths.add(row.path)
    );
    try {
      const enriched = await enrich(context, rows, mux, baseByProject);
      rows.forEach((row, index) => {
        const { git = null, pr = null, base } = enriched[index] ?? row;
        memory.details.set(detailKey(row), base == null ? { git, pr } : { git, pr, base });
      });
    } catch (err) {
      warn(`${host}: cannot read Git details (${err.message})`);
    }
    emit();
  }));

  memories.set(context, memory);
  return assemble(plan, memory, warnings, unreachable);
}

/**
 * Read every worktree and every agent session, host by host.
 *
 * `onSnapshot` receives the whole dashboard each time one host adds to it, so a slow or dead host never
 * holds the others back. The promise resolves with the complete snapshot.
 *
 * @param {Context} context
 * @param {string | undefined} mux multiplexer to reach other hosts with
 * @param {((snapshot: Snapshot) => void) | null} [onSnapshot]
 * @param {Record<string, string>} [baseByProject] the base branch chosen for each project
 * @returns {Promise<Snapshot>}
 */
export async function refresh(context, mux, onSnapshot, baseByProject = {}) {
  /** @type {Enrich | null} */
  let enrich = null;
  try {
    ({ enrich } = await import("./metadata.mjs"));
  } catch (err) {
    // Git details come from a sibling module. Without it the dashboard still lists every row.
    if (!/Cannot find module ['"][^'"]*metadata\.mjs['"]/.test(String(err?.message))) throw err;
  }
  return refreshWith(context, mux, onSnapshot, baseByProject, { enrich });
}
