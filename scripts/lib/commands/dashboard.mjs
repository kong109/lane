import { UsageError } from "../cli.mjs";
import { formatDashboard } from "../dashboard-table.mjs";
import { collectWorktrees } from "../dashboard/data.mjs";
import { MUX_IDS } from "../drivers/select.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {{ tab?: "agents" | "worktrees", session?: true, diff?: true, previewSize?: number, mux?: string }} DashboardOpts
 * @typedef {{
 *   interactive: (context: Context) => boolean,
 *   runtime: () => Promise<{ runDashboard: (context: Context, opts: DashboardOpts) => Promise<number> }>,
 * }} Terminal how the command reaches the terminal and the interactive dashboard
 */

const TABS = ["agents", "worktrees"];

/** @type {Terminal} */
const TERMINAL = {
  interactive: context => Boolean(process.stdin.isTTY && /** @type {{ isTTY?: boolean }} */ (context.stdout).isTTY),
  runtime: () => import("../dashboard/runtime.mjs"),
};

/**
 * @param {Record<string, unknown>} args
 * @returns {DashboardOpts} only the options the user gave
 */
function parseOptions(args) {
  /** @type {DashboardOpts} */
  const opts = {};
  if (args.mux !== undefined) {
    if (!MUX_IDS.includes(args.mux)) throw new UsageError(`unknown multiplexer "${args.mux}"`);
    opts.mux = args.mux;
  }
  if (args.tab !== undefined) {
    if (!TABS.includes(args.tab)) throw new UsageError(`unknown tab "${args.tab}"; use agents or worktrees`);
    opts.tab = args.tab;
  }
  if (args["preview-size"] !== undefined) {
    const size = Number(args["preview-size"]);
    if (!/^\d+$/.test(String(args["preview-size"])) || size < 10 || size > 90) {
      throw new UsageError(`invalid preview size "${args["preview-size"]}"; use a whole number from 10 to 90`);
    }
    opts.previewSize = size;
  }
  if (args.session) opts.session = true;
  if (args.diff) opts.diff = true;
  return opts;
}

/**
 * Open the interactive dashboard on a terminal. Print one snapshot for a pipe, `--json` or `--once`.
 *
 * @param {Context} context
 * @param {Record<string, unknown>} args
 * @param {Terminal} [terminal]
 * @returns {Promise<number>}
 */
export async function dispatch(context, args, terminal = TERMINAL) {
  const opts = parseOptions(args);
  if (!args.json && !args.once && terminal.interactive(context)) {
    const { runDashboard } = await terminal.runtime();
    return runDashboard(context, opts);
  }
  const snapshot = await collectWorktrees(context, opts.mux, text => context.stderr.write(`Warning: ${text}\n`));
  if (snapshot.unreachable.length) {
    context.stderr.write(`Warning: unreachable hosts or drivers: ${snapshot.unreachable.join(", ")}\n`);
  }
  context.stdout.write(args.json ? JSON.stringify(snapshot, null, 2) + "\n" : formatDashboard(snapshot.worktrees));
  return 0;
}

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "dashboard",
  aliases: [],
  summary: "Show worktrees and lane activity across projects and hosts.",
  flags: [
    { long: "json", summary: "Print the snapshot as JSON" },
    { long: "once", summary: "Print the snapshot as a table and exit" },
    { long: "tab", short: "t", value: "TAB", summary: "Open on a tab: agents or worktrees" },
    { long: "diff", short: "d", summary: "Open the diff of the current worktree" },
    { long: "preview-size", short: "P", value: "PERCENT", summary: "Preview size, from 10 to 90 percent" },
    { long: "session", short: "s", summary: "Show only agents in the current multiplexer session" },
    { long: "mux", value: "MUX", summary: "Multiplexer to use when contacting other hosts" },
  ],
  positionals: [],
  subcommands: [],
  run: (context, args) => dispatch(context, args),
};
