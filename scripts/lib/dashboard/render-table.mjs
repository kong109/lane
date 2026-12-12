import { agentIconSpans } from "./agent-icon.mjs";
import {
  agentName,
  agentSummarySpans,
  compactAge,
  elapsedSpans,
  fg,
  gitSpans,
  isRemote,
  prSpans,
  statusSpans,
  worktreeLabel,
} from "./render-format.mjs";
import { PLAIN, clean, nameText, spansWidth, truncate, truncateSpans } from "./render-text.mjs";

/**
 * The agents and worktrees tables. Headers, cells and widths all come from one
 * column registry, so a reordered config cannot pull them apart.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").Row} Row
 * @typedef {import("./render-format.mjs").State} State
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 *
 * @typedef {object} RowContext what a cell knows beyond its row
 * @property {number} index position in `state.rows`
 * @property {string} suffix pane number, when several agents share a worktree
 * @property {number} tableWidth
 *
 * @typedef {object} Column
 * @property {string} header
 * @property {(row: Row, frame: Frame, context: RowContext) => Span[]} cell
 * @property {number} [fixed] exact width
 * @property {number} [min] narrowest content width; also the width of an empty table
 * @property {number | ((tableWidth: number) => number)} [max] widest content width
 * @property {number} [pad] columns added after the content
 * @property {boolean} [fill] takes the remaining width when it is the last column
 * @property {boolean} [text] cut with an ellipsis; other cells are clipped
 * @property {"git" | "pr"} [fetched] shows a spinner in the header while loading
 * @property {(rows: Row[]) => boolean} [when] hides the column until it has something to show
 */

const GUTTER = 2;
const SPACING = 1;
const AGENT_NAME_MAX = 25;

const DEFAULT_AGENT_COLUMNS = ["number", "agent", "project", "worktree", "session", "tab", "machine", "git", "pr", "status", "time", "title"];
const DEFAULT_WORKTREE_COLUMNS = ["number", "project", "worktree", "machine", "git", "pr", "mux", "age", "agent"];

/** Columns give up width in this order when the table is too narrow. */
const SHRINK_ORDER = ["prompt", "title", "pr_title", "pr_issues", "session", "tab", "worktree", "project", "machine", "agent", "git", "pr"];

/** Columns leave in this order when even their narrowest widths do not fit. The rest always stay. */
const DROP_ORDER = ["prompt", "pr_issues", "pr_title", "window", "tab", "session", "machine", "project", "pr", "age", "mux", "git", "time"];

/** @param {Row[]} rows */
const anyRemote = (rows) => rows.some(isRemote);
/** @param {Row[]} rows */
const anyPr = (rows) => rows.some((row) => row.pr);

/**
 * @param {unknown} value
 * @returns {Span[]}
 */
const plain = (value) => [[clean(value), PLAIN]];

/**
 * @param {Row} row
 * @param {Frame} frame
 * @returns {import("./render-text.mjs").Style}
 */
function nameStyle(row, { palette, state }) {
  if (isCurrent(row, state)) return fg(palette.currentWorktreeFg);
  return row.main ? fg(palette.dimmed) : PLAIN;
}

/**
 * Rows of the current session stand out only while other sessions are listed.
 *
 * @param {Row} row
 * @param {State} state
 * @returns {boolean}
 */
function isCurrent(row, state) {
  return row.current === true && !state.sessionOnly;
}

/** @type {Record<string, Column>} */
const SHARED_COLUMNS = {
  number: {
    header: "#",
    fixed: 2,
    cell: (_row, { palette }, { index }) => [[index < 9 ? String(index + 1) : "", fg(palette.keycap)]],
  },
  project: { header: "Project", min: 5, max: 20, pad: 2, text: true, cell: (row) => plain(row.project) },
  machine: { header: "Machine", min: 7, max: 20, pad: 1, text: true, when: anyRemote, cell: (row) => plain(row.host) },
  git: { header: "Git", min: 4, max: 30, pad: 1, fetched: "git", cell: (row, frame) => gitSpans(row, frame) },
  pr_title: { header: "PR Title", min: 8, max: 60, pad: 1, fill: true, text: true, cell: (row) => plain(row.pr?.title) },
  pr_issues: { header: "PR Issues", min: 9, max: 40, pad: 1, fill: true, text: true, cell: (row) => plain(row.pr?.issues) },
};

/**
 * A column for a name only some multiplexers report. It shows once a row has one.
 *
 * @param {string} header
 * @param {"sessionName" | "tabName"} field
 * @returns {Column}
 */
function nameColumn(header, field) {
  return {
    header,
    min: 7,
    max: 20,
    pad: 1,
    text: true,
    when: (rows) => rows.some((row) => nameText(row[field])),
    cell: (row, { palette }) => {
      const name = nameText(row[field]);
      return name ? [[name, PLAIN]] : [["-", fg(palette.dimmed)]];
    },
  };
}

/** @type {Record<string, Column>} */
const AGENT_COLUMNS = {
  ...SHARED_COLUMNS,
  agent: { header: "Agent", fixed: 5, cell: (row, frame) => [["  ", PLAIN], ...agentIconSpans(row.kind, frame)] },
  worktree: {
    header: "Worktree",
    min: 8,
    max: AGENT_NAME_MAX,
    pad: 1,
    text: true,
    cell: (row, frame, { suffix }) => {
      const name = truncate(agentName(row), AGENT_NAME_MAX - suffix.length);
      /** @type {Span[]} */
      const spans = [[name, nameStyle(row, frame)]];
      if (suffix) spans.push([suffix, fg(frame.palette.dimmed)]);
      return spans;
    },
  },
  session: nameColumn("Session", "sessionName"),
  tab: nameColumn("Tab", "tabName"),
  pr: { header: "PR", min: 4, max: 20, pad: 1, fetched: "pr", when: anyPr, cell: (row, frame) => prSpans(row, frame) },
  window: {
    header: "Win",
    fixed: 4,
    cell: (row, { palette }) => [[Number.isFinite(row.order) ? String(row.order) : "", fg(palette.dimmed)]],
  },
  status: { header: "Status", fixed: 8, cell: (row, frame) => statusSpans(row, frame) },
  time: { header: "Time", fixed: 10, cell: (row, { palette }) => elapsedSpans(row.elapsed, palette) },
  title: { header: "Title", min: 5, max: 60, pad: 1, fill: true, text: true, cell: (row) => plain(row.title) },
  prompt: {
    header: "Prompt",
    min: 6,
    max: 60,
    pad: 1,
    fill: true,
    text: true,
    cell: (row, { palette }) => [[clean(row.prompt), fg(palette.dimmed)]],
  },
};

/** @type {Record<string, Column>} */
const WORKTREE_COLUMNS = {
  ...SHARED_COLUMNS,
  worktree: {
    header: "Worktree",
    min: 8,
    max: worktreeBudget,
    pad: 1,
    text: true,
    cell: (row, frame, { tableWidth }) => [[truncate(worktreeLabel(row), worktreeBudget(tableWidth)), nameStyle(row, frame)]],
  },
  pr: { header: "PR", min: 4, max: 16, pad: 1, fetched: "pr", when: anyPr, cell: (row, frame) => prSpans(row, frame) },
  mux: {
    header: "Mux",
    fixed: 4,
    cell: (row, { palette }) => (row.window ? [["●", fg(palette.success)]] : [["-", fg(palette.dimmed)]]),
  },
  age: {
    header: "Age",
    fixed: 4,
    cell: (row, { palette }) => [[typeof row.age_secs === "number" ? compactAge(row.age_secs) : "", fg(palette.dimmed)]],
  },
  agent: { header: "Agent", min: 5, max: Infinity, pad: 0, fill: true, cell: (row, frame) => agentSummarySpans(row, frame, "cell") },
};

/**
 * The worktree cell can carry a handle and a branch. Half the table leaves
 * room for every other column.
 *
 * @param {number} tableWidth
 * @returns {number}
 */
function worktreeBudget(tableWidth) {
  return Math.min(80, Math.max(25, Math.floor(tableWidth / 2)));
}

/**
 * The picker and table use the same column names and order. A saved choice
 * keeps even empty columns visible until the user restores the config.
 * @param {State} state
 * @param {boolean} [reset]
 */
export function tableColumns(state, reset = false) {
  const worktrees = state.tab === "worktrees";
  const registry = worktrees ? WORKTREE_COLUMNS : AGENT_COLUMNS;
  const defaults = worktrees ? DEFAULT_WORKTREE_COLUMNS : DEFAULT_AGENT_COLUMNS;
  const config = worktrees ? state.config?.worktree_columns : state.config?.agent_columns;
  const saved = reset ? null : worktrees ? state.worktreeColumns : state.agentColumns;
  const configured = saved ?? config;
  const names = Array.isArray(configured) ? configured.filter(name => Object.hasOwn(registry, name)) : [];
  const visible = new Set(names.length ? names : defaults);
  const order = new Set([...visible, ...Object.keys(registry)]);
  return [...order].map(name => ({
    name, column: registry[name], visible: visible.has(name), explicit: Boolean(saved),
  }));
}

/**
 * @param {Row[]} rows
 * @returns {string[]} a pane suffix per row, numbering agents that share a worktree
 */
function paneSuffixes(rows) {
  const key = (/** @type {Row} */ row) => `${row.host}\0${row.path}`;
  /** @type {Map<string, number>} */
  const totals = new Map();
  for (const row of rows) totals.set(key(row), (totals.get(key(row)) ?? 0) + 1);
  /** @type {Map<string, number>} */
  const seen = new Map();
  return rows.map((row) => {
    if ((totals.get(key(row)) ?? 0) < 2) return "";
    const position = (seen.get(key(row)) ?? 0) + 1;
    seen.set(key(row), position);
    return ` (${position})`;
  });
}

/**
 * @typedef {{ name: string, column: Column, cells: Span[][], explicit: boolean }} Laid a column with the cell of every row
 */

/**
 * @param {Laid} laid
 * @returns {number} the narrowest the column can be
 */
function floorOf({ column }) {
  return column.fixed ?? (column.min ?? 0) + (column.pad ?? 0);
}

/**
 * Size every column. Each takes its content width within its bounds, and a
 * trailing fill column takes what is left. When the table is too narrow,
 * columns shrink toward their narrowest in `SHRINK_ORDER`.
 *
 * @param {Laid[]} columns
 * @param {number} tableWidth
 * @param {number} room width for the columns, without gutter
 * @returns {{ widths: number[], fits: boolean }}
 */
function columnWidths(columns, tableWidth, room) {
  const last = columns.length - 1;
  const filling = columns[last]?.column.fill === true;
  const widths = columns.map(({ column, cells }, at) => {
    if (column.fixed !== undefined) return column.fixed;
    if (filling && at === last) return floorOf(columns[at]);
    const min = column.min ?? 0;
    const max = typeof column.max === "function" ? column.max(tableWidth) : (column.max ?? Infinity);
    const content = cells.reduce((widest, cell) => Math.max(widest, spansWidth(cell)), cells.length > 0 ? 0 : min);
    return Math.min(max, Math.max(min, content)) + (column.pad ?? 0);
  });

  let overflow = widths.reduce((sum, width) => sum + width, 0) + SPACING * last - room;
  for (const name of SHRINK_ORDER) {
    if (overflow <= 0) break;
    const at = columns.findIndex((entry) => entry.name === name);
    if (at === -1 || (filling && at === last)) continue;
    const give = Math.min(overflow, Math.max(0, widths[at] - floorOf(columns[at])));
    widths[at] -= give;
    overflow -= give;
  }
  if (filling) widths[last] = Math.max(0, widths[last] - overflow);
  return { widths, fits: filling ? widths[last] >= floorOf(columns[last]) : overflow <= 0 };
}

/**
 * Fit the columns to the table, dropping the least important ones when the
 * table cannot hold them all.
 *
 * @param {Laid[]} columns
 * @param {number} tableWidth
 * @param {number} room
 * @returns {{ columns: Laid[], widths: number[] }}
 */
function fitColumns(columns, tableWidth, room) {
  let kept = columns;
  const dropOrder = columns[0]?.explicit ? columns.map(entry => entry.name).reverse() : DROP_ORDER;
  for (const name of [null, ...dropOrder]) {
    if (name !== null) {
      if (kept.length === 1 || !kept.some((entry) => entry.name === name)) continue;
      kept = kept.filter((entry) => entry.name !== name);
    }
    const { widths, fits } = columnWidths(kept, tableWidth, room);
    if (fits || kept.length === 1) return { columns: kept, widths };
  }
  return { columns: kept, widths: columnWidths(kept, tableWidth, room).widths };
}

/** @type {WeakMap<State, Record<string, number>>} */
const offsets = new WeakMap();

/**
 * Scroll as little as possible to keep the selection visible, like a list
 * that remembers where it was. The memory lives beside the state, not in it.
 *
 * @param {State} state
 * @param {number} selected
 * @param {number} total
 * @param {number} visible
 * @returns {number} index of the first visible row
 */
function scrollOffset(state, selected, total, visible) {
  const memo = offsets.get(state) ?? {};
  offsets.set(state, memo);
  let offset = memo[state.tab] ?? 0;
  if (selected < offset) offset = selected;
  else if (selected >= offset + visible) offset = selected - visible + 1;
  offset = Math.max(0, Math.min(offset, total - visible));
  memo[state.tab] = offset;
  return offset;
}

/**
 * Draw the table of the active tab.
 *
 * @param {Frame} frame
 * @param {Rect} area
 * @returns {{ selectedY: number | null }} where the selected row landed, for anchoring a menu
 */
export function drawTable(frame, area) {
  const { state, canvas, palette } = frame;
  const rows = Array.isArray(state.rows) ? state.rows : [];
  const worktrees = state.tab === "worktrees";
  // An empty worktree table draws no header, so widths do not jump when rows arrive.
  if (area.w <= 0 || area.h <= 0 || (worktrees && rows.length === 0)) return { selectedY: null };

  const enabled = tableColumns(state).filter(entry => entry.visible);
  const populated = enabled.filter(({ explicit, column }) => explicit || !column.when || column.when(rows));
  const resolved = populated.length ? populated : enabled;
  const suffixes = worktrees ? [] : paneSuffixes(rows);
  const laid = resolved.map(({ name, column, explicit }) => ({
    name,
    column,
    explicit,
    cells: rows.map((row, index) => column.cell(row, frame, { index, suffix: suffixes[index] ?? "", tableWidth: area.w })),
  }));

  const selected = rows.length > 0 ? Math.min(Math.max(0, state.index | 0), rows.length - 1) : -1;
  const gutter = selected === -1 ? 0 : GUTTER;
  const { columns, widths } = fitColumns(laid, area.w, area.w - gutter);
  const right = area.x + area.w;
  const lefts = [];
  for (let at = 0, x = area.x + gutter; at < columns.length; x += widths[at] + SPACING, at += 1) lefts.push(x);

  const agent = worktrees ? -1 : columns.findIndex(entry => entry.name === "agent");
  // A logo needs its whole column on screen. A dialog takes the images down, so rows show symbols under it.
  const logoX = agent >= 0 && !state.dialog && !state.prompts && lefts[agent] + widths[agent] <= right ? lefts[agent] + 1 : undefined;
  const headerStyle = fg(palette.header, { bold: true });
  columns.forEach(({ column }, at) => {
    const limit = Math.min(right, lefts[at] + widths[at]);
    const end = canvas.text(lefts[at], area.y, column.header, headerStyle, limit);
    if (column.fetched && state.loading) canvas.text(end + 1, area.y, frame.spinner, fg(palette.dimmed), limit);
  });

  const visible = area.h - 1;
  if (visible <= 0 || selected === -1) return { selectedY: null };
  const offset = scrollOffset(state, selected, rows.length, visible);

  let selectedY = null;
  for (let index = offset; index < Math.min(rows.length, offset + visible); index += 1) {
    const y = area.y + 1 + index - offset;
    const logo = logoX !== undefined && state.agentArt?.has(rows[index].kind ?? "") === true;
    columns.forEach(({ column, cells }, at) => {
      // The image fills this cell, so no text goes under it.
      if (logo && at === agent) return;
      const spans = column.text ? truncateSpans(cells[index], widths[at]) : cells[index];
      canvas.spans(lefts[at], y, spans, Math.min(right, lefts[at] + widths[at]));
    });
    const line = { x: area.x, y, w: area.w, h: 1 };
    if (isCurrent(rows[index], state)) canvas.restyle(line, { bg: palette.currentRowBg });
    if (index === selected) {
      canvas.text(area.x, y, "▌ ", fg(palette.info), right);
      canvas.restyle(line, { bg: palette.highlightRowBg });
      selectedY = y;
    }
    frame.hits.push({ ...line, action: "row", value: index, ...(logo && { iconX: logoX }) });
  }
  return { selectedY };
}
