import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { defaultContext } from "../context.mjs";
import { currentBranch, defaultBranch, hostWorktreeHead, mainWorktreeRoot, normalizeGitPath, probeGitDir } from "../git.mjs";
import { findTarget, readLane } from "../lanes.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {import("../types.mjs").Lane} Lane
 * @typedef {import("../types.mjs").LaneDriver} LaneDriver
 * @typedef {import("../dashboard-table.mjs").DashboardRow & {
 *   lane?: Lane | null,
 *   git?: { head?: string | null } | null,
 *   mux?: string | null,
 *   session?: string | null,
 *   cwd?: string | null,
 * }} Row
 * @typedef {{
 *   io: Io,
 *   lane: Lane | null,
 *   kept: boolean,
 *   main: boolean,
 *   branch: string | null,
 *   cwd: string,
 * }} Checked
 */

const KEEP_FILE = "lane-keep";
// C0 and C1 controls and DEL. Text from a host must not drive the terminal.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const HAS_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * One printable line from text that may hold terminal controls.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function plain(text) {
  return String(text ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r?\n/g, " ")
    .replace(CONTROL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The name a row is shown by.
 *
 * @param {Row} row
 * @returns {string}
 */
export function labelOf(row) {
  const name = row.handle || row.branch || baseName(row.path) || "worktree";
  return plain(name);
}

/**
 * @param {string} path
 * @returns {string}
 */
function baseName(path) {
  const norm = normalizeGitPath(path ?? "");
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

/**
 * @param {string} path
 * @returns {string}
 */
function realLocal(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Whether two paths name the same directory on `host`. Local paths are
 * compared after resolving links, because Git and the scan may spell them differently.
 *
 * @param {string} host
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function samePath(host, a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) return false;
  if (normalizeGitPath(a) === normalizeGitPath(b)) return true;
  if (host !== "local") return false;
  return normalizeGitPath(realLocal(a)) === normalizeGitPath(realLocal(b));
}

/**
 * @param {string} dir
 * @param {string} root
 * @returns {boolean}
 */
function insideLocal(dir, root) {
  const inner = realLocal(dir);
  const outer = realLocal(root);
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

/**
 * @param {Row} row
 * @returns {{ handle: string, project: string } | null}
 */
function laneIdentity(row) {
  if (row.lane && typeof row.lane.handle === "string") {
    return { handle: row.lane.handle, project: row.lane.project };
  }
  if (row.record === "lane" && row.handle) {
    return { handle: row.handle, project: row.project };
  }
  return null;
}

/**
 * A context for running one Lane command for the dashboard. Output is
 * collected instead of printed, since the dashboard owns the screen. `stdin`
 * is what a prompt reads, so no command ever waits on the terminal.
 *
 * @param {Context} context
 * @param {string} cwd
 * @param {unknown} stdin
 * @returns {{ ctx: Context, output: () => { out: string, err: string } }}
 */
export function serviceContext(context, cwd, stdin) {
  let out = "";
  let err = "";
  const sameCwd = cwd === context.cwd;
  /** @type {Io} */
  const local = sameCwd
    ? context.local
    : {
        ...context.local,
        exec: (argv, opts = {}) => context.local.exec(argv, { ...opts, cwd: opts.cwd ?? cwd }),
      };
  const ctx = defaultContext({
    cwd,
    env: context.env,
    home: context.home,
    dirs: context.dirs,
    self: context.self,
    now: context.now,
    driverFor: context.driverFor,
    ioFor: context.ioFor,
    hostName: context.hostName,
    local,
    ...(sameCwd ? { config: context.config } : {}),
    stdout: /** @type {any} */ ({
      write(chunk) {
        out += String(chunk);
        return true;
      },
    }),
    stderr: /** @type {any} */ ({
      write(chunk) {
        err += String(chunk);
        return true;
      },
    }),
  });
  /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ctx)).stdin = stdin;
  return { ctx, output: () => ({ out, err }) };
}

/**
 * The reason a Lane command gave for failing, as one line.
 *
 * @param {string} err
 * @param {string} out
 * @param {string} command
 * @returns {string}
 */
function failureText(err, out, command) {
  const lines = `${err}\n${out}`
    .split(/\r?\n/)
    .map((line) => plain(line))
    .filter((line) => line.length > 0);
  const marked = lines.filter((line) => /^(Error:|✗)\s*/.test(line));
  const pick = marked.length > 0 ? marked[marked.length - 1] : lines[lines.length - 1];
  const text = (pick ?? "").replace(/^(Error:|✗)\s*/, "");
  return text.length > 0 ? text : `lane ${command} failed`;
}

/**
 * Run one Lane command in-process, in `cwd`, and return what it printed.
 * A non-zero exit throws the command's own reason.
 *
 * @param {Context} context
 * @param {string} cwd
 * @param {string[]} argv
 * @param {unknown} stdin
 * @returns {Promise<{ out: string, err: string }>}
 */
export async function runService(context, cwd, argv, stdin) {
  const { main } = await import("../cli.mjs");
  const svc = serviceContext(context, cwd, stdin);
  /** @type {number} */
  let code;
  try {
    code = await main(argv, svc.ctx);
  } catch (error) {
    throw new Error(plain(error instanceof Error ? error.message : error) || `lane ${argv[0]} failed`);
  }
  const printed = svc.output();
  if (code !== 0) throw new Error(failureText(printed.err, printed.out, argv[0]));
  return printed;
}

/**
 * Look at a row's worktree again on its host and refuse when it is no longer
 * what the dashboard showed: gone, taken over by another lane, tracked or
 * untracked since, or on another branch. Every change to a worktree starts here.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @returns {Promise<Checked>}
 */
export async function recheck(context, mux, row) {
  if (!row || typeof row.path !== "string" || row.path.length === 0) {
    throw new Error("No worktree is selected");
  }
  const label = labelOf(row);
  if (row.record === "foreign") {
    throw new Error(`'${label}' belongs to another Lane controller; manage it from there`);
  }
  if (row.record === "forgotten") {
    throw new Error(`'${label}' is no longer tracked here; refresh and try again`);
  }
  const host = row.host || "local";
  const hostMux = row.lane?.mux ?? row.mux ?? mux ?? null;
  if (host !== "local" && !hostMux) {
    throw new Error(`No connection to '${plain(host)}' is known for '${label}'`);
  }
  const io = host === "local" ? context.local : await context.ioFor(host, /** @type {any} */ (hostMux));

  const changed = () => new Error(`'${label}' changed since the last refresh; refresh and try again`);

  const dir = await probeGitDir(io, row.path);
  if (!dir) throw new Error(`'${label}' is gone; refresh and try again`);

  /** @type {Lane | null} */
  let lane;
  try {
    lane = await readLane(io, row.path);
  } catch {
    throw changed();
  }
  const shown = laneIdentity(row);
  if ((shown === null) !== (lane === null)) throw changed();
  if (shown && lane && (shown.handle !== lane.handle || shown.project !== lane.project)) throw changed();

  const branch = await currentBranch(io, row.path).catch(() => null);
  if (row.branch !== undefined && row.branch !== branch) throw changed();

  const mainRoot = await mainWorktreeRoot(io, row.path);
  const main = samePath(host, mainRoot, row.path);
  const kept = (await io.read(`${normalizeGitPath(dir)}/${KEEP_FILE}`)) !== null;
  const cwd = host === "local" ? mainRoot : (row.cwd ?? context.cwd);

  return { io, lane, kept, main, branch, cwd };
}

/**
 * The name that makes Lane's own lookup land on exactly this row's worktree.
 * Each candidate is resolved the way the commands resolve it and accepted only
 * when it comes back as the row's host and path, so a same-named lane of
 * another project or host is never touched.
 *
 * @param {Context} context
 * @param {Row} row
 * @param {Checked} checked
 * @returns {Promise<string>}
 */
export async function exactName(context, row, checked) {
  const host = row.host || "local";
  /** @type {string[]} */
  const candidates = [];
  if (checked.lane) {
    candidates.push(`${checked.lane.project}:${checked.lane.handle}`, checked.lane.handle);
  } else {
    if (host !== "local") {
      throw new Error(`'${labelOf(row)}' is not a lane; manage it on '${plain(host)}'`);
    }
    const dirName = baseName(row.path);
    if (dirName) candidates.push(dirName);
    if (checked.branch) candidates.push(checked.branch);
  }

  const { ctx } = serviceContext(context, checked.cwd, "");
  for (const name of candidates) {
    if (typeof name !== "string" || name.length === 0) continue;
    try {
      const found = await findTarget(ctx, name);
      if (found.host !== host || !samePath(host, found.worktree, row.path)) continue;
      if (checked.lane && found.lane?.handle !== checked.lane.handle) continue;
      if (!checked.lane && found.lane) continue;
      return name;
    } catch {
      // Not found or ambiguous under this name; try the next one.
    }
  }
  throw new Error(`'${labelOf(row)}' cannot be named apart from another lane; use lane from its checkout`);
}

/**
 * Whether the dashboard runs in this row: in its worktree, or in its window.
 *
 * @param {Context} context
 * @param {LaneDriver | null} driver
 * @param {Row} row
 * @param {Lane | null} lane
 * @returns {Promise<boolean>}
 */
export async function isCurrent(context, driver, row, lane) {
  if ((row.host || "local") === "local" && insideLocal(context.cwd, row.path)) return true;
  if (!driver) return false;
  const refs = new Set([row.session, lane?.session].filter((ref) => typeof ref === "string" && ref.length > 0));
  for (const ref of refs) {
    try {
      if (await driver.isCurrent(/** @type {string} */ (ref))) return true;
    } catch {
      // A reference the driver cannot read is not the current one.
    }
  }
  return false;
}

/**
 * The branch a project never deletes: the configured `main_branch`, else the
 * repository's default branch.
 *
 * @param {Context} context
 * @param {Row} row
 * @param {Checked} checked
 * @returns {Promise<string | null>}
 */
async function mainBranchOf(context, row, checked) {
  try {
    const config = await serviceContext(context, checked.cwd, "").ctx.config();
    if (typeof config.main_branch === "string" && config.main_branch.length > 0) return config.main_branch;
  } catch {
    // A config that does not load is the command's to report.
  }
  try {
    return await defaultBranch(checked.io, row.path);
  } catch {
    return null;
  }
}

/**
 * Remove a row's worktree, its window and, unless kept, its branch, through
 * `lane remove`. The main worktree, the main branch, a kept worktree, a lane
 * of another controller and the worktree the dashboard runs in are refused.
 * Uncommitted changes need `force`. Unmerged commits go ahead only when the
 * row already showed them, or with `force`, so the dialog's confirmation
 * covers what is deleted.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {LaneDriver | null} driver
 * @param {Row} row
 * @param {{ keepBranch?: boolean, force?: boolean }} options
 * @returns {Promise<string>}
 */
export async function removeRow(context, mux, driver, row, options) {
  const label = labelOf(row);
  const checked = await recheck(context, mux, row);
  if (checked.main || row.main) throw new Error("Cannot remove the main worktree");
  if (checked.kept || row.kept === true) throw new Error(`'${label}' is kept; remove its keep mark first`);
  if (await isCurrent(context, driver, row, checked.lane)) {
    throw new Error(`Cannot remove '${label}': this dashboard runs in it`);
  }
  const mainBranch = await mainBranchOf(context, row, checked);
  if (mainBranch && checked.branch === mainBranch) {
    throw new Error(`Cannot delete the main branch ('${plain(mainBranch)}')`);
  }

  const name = await exactName(context, row, checked);
  if (row.git?.head && await hostWorktreeHead(checked.io, row.path) !== row.git.head) {
    throw new Error(`'${label}' has changed commits. Refresh and confirm again.`);
  }
  const force = options.force === true;
  const argv = ["remove"];
  if (force) argv.push("--force");
  if (options.keepBranch === true) argv.push("--keep-branch");
  argv.push("--", name);

  const answer = force || row.merged === "unmerged" ? "y" : "";
  const { out } = await runService(context, checked.cwd, argv, async () => answer);
  if (/\bAborted\.\s*$/.test(out)) {
    throw new Error(`'${label}' has commits that are not merged; refresh and confirm again`);
  }
  return /Scheduled removal/.test(out) ? `Removal scheduled for '${label}'` : `Removed '${label}'`;
}

/**
 * Close a row's window and leave its worktree alone. A lane closes through
 * `lane close`. A window Lane does not track closes through the driver.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {LaneDriver | null} driver
 * @param {Row} row
 * @returns {Promise<string>}
 */
export async function closeRow(context, mux, driver, row) {
  const label = labelOf(row);
  const checked = await recheck(context, mux, row);
  if (await isCurrent(context, driver, row, checked.lane)) {
    throw new Error(`Cannot close '${label}': this dashboard runs in it`);
  }
  if (checked.lane) {
    const name = await exactName(context, row, checked);
    await runService(context, checked.cwd, ["close", "--", name], "");
    return `Closed '${label}'`;
  }
  if (!driver || typeof row.session !== "string" || row.session.length === 0) {
    throw new Error(`'${label}' has no open window`);
  }
  if (!(await driver.alive(row.session))) throw new Error(`'${label}' has no open window`);
  await driver.close(row.session);
  return `Closed '${label}'`;
}

/**
 * Open a row's worktree with `lane open`, which shows its window or starts
 * one, and return the lane's session afterwards. An untracked worktree
 * becomes a lane this way.
 *
 * @param {Context} context
 * @param {string | null | undefined} mux
 * @param {Row} row
 * @param {{ background?: boolean }} [options]
 * @returns {Promise<{ session: string | null, mux: string | null }>}
 */
export async function openRow(context, mux, row, options = {}) {
  const checked = await recheck(context, mux, row);
  const name = await exactName(context, row, checked);
  const argv = ["open"];
  if (options.background === true) argv.push("--background");
  argv.push("--", name);
  await runService(context, checked.cwd, argv, "");
  const lane = await readLane(checked.io, row.path).catch(() => null);
  return { session: lane?.session ?? null, mux: lane?.mux ?? null };
}

/**
 * @param {unknown} value
 * @param {string} what
 * @returns {string}
 */
function refName(value, what) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) throw new Error(`${what} is empty`);
  if (HAS_CONTROL_RE.test(text)) throw new Error(`${what} has characters Git does not allow`);
  return text;
}

/**
 * Create a lane in the row's project with `lane add`, without taking the
 * user away from the dashboard. `options.pr` checks out a pull request.
 * Otherwise `options.branch` names the branch, started from `options.base`
 * when one is given. Where the lane runs follows the project's config.
 *
 * @param {Context} context
 * @param {Row | null | undefined} row
 * @param {{ branch?: string, pr?: number | string, base?: string | null }} options
 * @returns {Promise<string>}
 */
export async function addRow(context, row, options) {
  /** @type {string} */
  let cwd = context.cwd;
  if (row) {
    const host = row.host || "local";
    if (host === "local") {
      cwd = row.cwd || row.path || context.cwd;
    } else if (row.cwd) {
      cwd = row.cwd;
    } else {
      throw new Error(`No local checkout of '${plain(row.project)}' to add a lane from`);
    }
  }

  const argv = ["add", "--background"];
  if (options.pr !== undefined && options.pr !== null && options.pr !== "") {
    const number = Number(options.pr);
    if (!Number.isInteger(number) || number <= 0) throw new Error("PR number must be a positive number");
    argv.push("--pr", String(number));
    await runService(context, cwd, argv, "");
    return `Checked out PR #${number}`;
  }

  const branch = refName(options.branch, "Branch name");
  if (typeof options.base === "string" && options.base.trim().length > 0) {
    argv.push(`--base=${refName(options.base, "Base branch")}`);
  }
  argv.push("--", branch);
  await runService(context, cwd, argv, "");
  return `Created '${plain(branch)}'`;
}
