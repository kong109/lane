import { formatElapsed } from "./status.mjs";

/**
 * One worktree in the dashboard. `null` means the fact could not be determined,
 * which the table shows as `?` so it never reads as "no".
 *
 * @typedef {object} DashboardRow
 * @property {string} host
 * @property {string} project
 * @property {string | null} handle
 * @property {string} path
 * @property {string | null} branch `null` for a detached HEAD
 * @property {"merged" | "squash-merged" | "unmerged" | null} merged
 * @property {boolean | null} clean
 * @property {number | null} age_secs
 * @property {boolean | null} window
 * @property {"working" | "waiting" | "done" | "stalled" | "-"} status
 * @property {"lane" | "foreign" | "forgotten" | "untracked"} record
 * @property {boolean} stale
 * @property {boolean} main
 * @property {boolean} kept
 */

const UNKNOWN = "?";

/** @type {Record<DashboardRow["record"], string>} */
const RECORD_LABELS = {
  lane: "lane",
  foreign: "managed elsewhere",
  forgotten: "forgotten",
  untracked: "no record",
};

/**
 * @param {boolean | null} value
 * @param {string} yes
 * @param {string} no
 * @returns {string}
 */
function formatTristate(value, yes, no) {
  if (value === null) return UNKNOWN;
  return value ? yes : no;
}

/**
 * @param {DashboardRow} row
 * @returns {string}
 */
function formatFlags(row) {
  const flags = [];
  if (row.stale) flags.push("STALE");
  if (row.main) flags.push("main");
  if (row.kept) flags.push("keep");
  return flags.length > 0 ? flags.join(",") : "-";
}

/** @type {Array<{ header: string, value: (row: DashboardRow) => string }>} */
const COLUMNS = [
  { header: "HOST", value: (row) => row.host },
  { header: "PROJECT", value: (row) => row.project },
  { header: "BRANCH", value: (row) => row.branch ?? "(detached)" },
  { header: "MERGED", value: (row) => row.merged ?? UNKNOWN },
  { header: "CLEAN", value: (row) => formatTristate(row.clean, "clean", "dirty") },
  {
    header: "AGE",
    value: (row) =>
      row.age_secs !== null ? formatElapsed(row.age_secs * 1000, "coarse") : UNKNOWN,
  },
  { header: "WINDOW", value: (row) => formatTristate(row.window, "open", "no") },
  { header: "STATUS", value: (row) => row.status },
  { header: "RECORD", value: (row) => RECORD_LABELS[row.record] },
  { header: "FLAGS", value: formatFlags },
  // Last and unpadded: a path can be long.
  { header: "LANE/PATH", value: (row) => row.handle ?? row.path },
];

/**
 * Render dashboard rows as a one-shot text table, in the order given.
 *
 * @param {DashboardRow[]} rows
 * @returns {string} newline-terminated
 */
export function formatDashboard(rows) {
  if (rows.length === 0) return "No worktrees found.\n";

  const cells = [
    COLUMNS.map((col) => col.header),
    ...rows.map((row) => COLUMNS.map((col) => col.value(row))),
  ];
  const widths = COLUMNS.map((_, idx) => cells.reduce((max, line) => Math.max(max, line[idx].length), 0));

  return `${cells
    .map((line) =>
      line.map((cell, idx) => (idx === line.length - 1 ? cell : cell.padEnd(widths[idx]))).join("  "),
    )
    .join("\n")}\n`;
}
