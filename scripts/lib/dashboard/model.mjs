/**
 * Dashboard UI state and key/mouse bindings. Pure and synchronous: no terminal IO, no services.
 *
 * Runtime hooks (everything else on the state is owned by this module):
 * - Call `setSnapshot(state, snapshot)` for every data update and `updateRows(state)` after changing
 *   `state.project`, `state.filter` or `state.tab` from outside.
 * - Route events to `handleEvent(state, event, hits)` only while `state.dialog` and `state.diff` are
 *   null. Run the returned Effect. Row effects carry `row`, the target captured at key time; act on
 *   that row, not on a later `state.rows[state.index]`.
 * - Effect `input` carries `event` and `row` (the pinned input target, which stays selected and
 *   visible through re-sorts and filters). While that target is missing from the snapshot, input
 *   events are swallowed, never run as commands.
 * - Effect `last` carries `id` and `row`. After any successful jump call `recordJump(state, row.id)`
 *   so Backspace toggles between the two most recent targets.
 * - Set `state.pageSize` from `render().pageSize` (PageUp/PageDown) and optionally
 *   `state.previewRows` (visible preview lines; Ctrl+u/Ctrl+d scroll half of it).
 * - Set `state.preview`, `state.message`, `state.loading`, `state.dialog`, `state.diff`. The model
 *   resets `state.previewScroll` when the selected row changes; reload `state.preview` when
 *   `state.rows[state.index]?.id` changes. `state.message` is cleared on the next normal-mode key.
 * - `opts.diff` is not acted on here: open the diff for the initial row after the first snapshot.
 * - Persist `preferences(state)` after an event changes it. Values forced by `opts` (`session`,
 *   `previewSize`) are not persisted until the user changes them.
 * - `state.tip` is true until the user hides the tip with `x`.
 * - Mouse events may carry `time` (ms) for double-click detection; `Date.now()` is used otherwise.
 * - Palette and footer run a command by passing `{type: "key", key}` with the key from
 *   `commands(state)`. The `1-9` entry is display only. While `state.diff` is set the keys are the
 *   ones `diffEvent` accepts, so send them there.
 * - Open the help dialog with `helpCommands(state)`, which also lists shortcuts that cannot run now.
 */

import { nameText } from "./render-text.mjs";
import { scrollPin, shownPin, unpin } from "./prompt-overlay.mjs";

/** @typedef {import("../dashboard-table.mjs").DashboardRow} DashboardRow */
/** @typedef {"agents" | "worktrees"} Tab */
/** @typedef {"priority" | "project" | "recency" | "natural" | "session" | "tab"} SortMode */
/** @typedef {"both" | "primary" | "linked"} WorktreeView */
/** @typedef {"natural" | "age"} WorktreeSort */
/** @typedef {"normal" | "input" | "filter"} Mode */

/**
 * @typedef {DashboardRow & {
 *   id: string, lane: object | null, mux: string | null, session: string | null, cwd: string | null,
 *   title: string, elapsed: number | null, kind: string | null, current: boolean, order: number,
 *   sessionName?: string, tabName?: string,
 *   base: string | null,
 *   git: { added: number, deleted: number, branchAdded: number, branchDeleted: number, gone: boolean } | null,
 *   pr: { number: number, title: string, url: string, state: "OPEN" | "CLOSED" | "MERGED",
 *     checks: "pending" | "pass" | "fail" | null, issues: string } | null,
 * }} Row
 */
/** @typedef {{ worktrees: Row[], agents: Row[], warnings: string[] }} Snapshot */
/**
 * @typedef {{ type: "key", key: string, raw: string }
 *   | { type: "paste", text: string }
 *   | { type: "mouse", x: number, y: number, button: "left" | "right" | "up" | "down", time?: number }} Event
 */
/** @typedef {{ x: number, y: number, w: number, h: number, action: string, value?: unknown }} Hit */
/** @typedef {{ type: string, row?: Row | null, event?: Event, id?: string | null }} Effect */
/** @typedef {{ key: string, label: string }} Command */
/**
 * @typedef {object} Prefs
 * @property {SortMode} sort
 * @property {WorktreeSort} worktreeSort
 * @property {WorktreeView} worktreeView
 * @property {string[] | null} agentColumns
 * @property {string[] | null} worktreeColumns
 * @property {boolean} sessionOnly
 * @property {boolean} hideStale
 * @property {number} previewSize
 * @property {string} theme
 * @property {string | null} lastId
 * @property {string | null} jumpedId
 * @property {Record<string, string>} baseByProject
 */
/**
 * @typedef {object} State
 * @property {Record<string, any>} config
 * @property {Tab} tab
 * @property {SortMode} sort
 * @property {WorktreeSort} worktreeSort
 * @property {WorktreeView} worktreeView
 * @property {string[] | null} agentColumns
 * @property {string[] | null} worktreeColumns
 * @property {boolean} sessionOnly
 * @property {boolean} hideStale
 * @property {number} previewSize
 * @property {string} theme
 * @property {string | null} lastId
 * @property {Record<string, string>} baseByProject
 * @property {string | null} project
 * @property {string} filter
 * @property {Mode} mode
 * @property {Snapshot} snapshot
 * @property {Row[]} rows
 * @property {number} index
 * @property {number} previewScroll
 * @property {string} preview
 * @property {string} message
 * @property {boolean} loading
 * @property {object | null} dialog
 * @property {object | null} diff
 * @property {import("./prompt-overlay.mjs").PromptOverlay | null} prompts open prompt history list
 * @property {import("./prompt-overlay.mjs").PromptPin | null} pin preview held at a past prompt
 * @property {boolean} tip
 * @property {number} pageSize
 * @property {number} [previewRows]
 * @property {string | null} inputId row id that input mode forwards to
 * @property {string | null} jumpId most recent jump target of this run
 * @property {Record<Tab, string | null>} selected sticky selection id per tab
 * @property {{ previewSize?: number, sessionOnly?: boolean }} saved prefs kept while an opts override is untouched
 * @property {{ id: string, time: number } | null} click
 */

export const THEMES = [
  "default",
  "emberforge",
  "glacier-signal",
  "obsidian-pop",
  "slate-garden",
  "phosphor-arcade",
  "lasergrid",
  "mossfire",
  "night-sorbet",
  "graphite-code",
  "festival-circuit",
  "teal-drift",
];

/**
 * What the sort picker offers on each tab, in the order shown. The first entry is the
 * default. Project takes `o` because `j` and `k` move the cursor in list dialogs.
 *
 * @type {{ agents: Array<{ key: string, mode: SortMode, label: string }>,
 *   worktrees: Array<{ key: string, mode: WorktreeSort, label: string }> }}
 */
export const SORT_CHOICES = {
  agents: [
    { key: "p", mode: "priority", label: "Priority" },
    { key: "o", mode: "project", label: "Project" },
    { key: "r", mode: "recency", label: "Recency" },
    { key: "n", mode: "natural", label: "Natural" },
    { key: "s", mode: "session", label: "Session" },
    { key: "t", mode: "tab", label: "Tab" },
  ],
  worktrees: [
    { key: "n", mode: "natural", label: "Natural" },
    { key: "a", mode: "age", label: "Age" },
  ],
};
export const SORT_MODES = SORT_CHOICES.agents.map(({ mode }) => mode);
export const WORKTREE_SORTS = SORT_CHOICES.worktrees.map(({ mode }) => mode);

/** @type {WorktreeView[]} */
const WORKTREE_VIEWS = ["both", "primary", "linked"];

const PREVIEW_MIN = 10;
const PREVIEW_MAX = 90;
const PREVIEW_STEP = 10;
const WHEEL_LINES = 3;
const DOUBLE_CLICK_MS = 400;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** @type {Record<string, number>} */
const STATUS_RANK = { waiting: 0, done: 1, working: 2 };
const STALE_RANK = 3;

/**
 * @template T
 * @param {readonly T[]} allowed
 * @param {...unknown} candidates
 * @returns {T}
 */
function firstValid(allowed, ...candidates) {
  for (const candidate of candidates) {
    if (allowed.includes(/** @type {T} */ (candidate))) return /** @type {T} */ (candidate);
  }
  return allowed[0];
}

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function previewPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, Math.round(value)));
}

/**
 * @param {Record<string, any>} [config]
 * @param {Partial<Prefs>} [prefs]
 * @param {{ tab?: Tab, session?: boolean, diff?: boolean, previewSize?: number, mux?: string }} [opts]
 * @returns {State}
 */
export function createModel(config = {}, prefs = {}, opts = {}) {
  const savedPreview = previewPercent(prefs.previewSize);
  const forcedPreview = previewPercent(opts.previewSize);
  /** @type {State["saved"]} */
  const saved = {};
  if (forcedPreview !== undefined) saved.previewSize = savedPreview;
  if (opts.session) saved.sessionOnly = prefs.sessionOnly === true;

  return {
    config,
    tab: firstValid(/** @type {Tab[]} */ (["agents", "worktrees"]), opts.tab),
    sort: firstValid(SORT_MODES, prefs.sort, config.sort_mode),
    worktreeView: firstValid(WORKTREE_VIEWS, prefs.worktreeView),
    agentColumns: prefs.agentColumns ?? null,
    worktreeColumns: prefs.worktreeColumns ?? null,
    worktreeSort: firstValid(WORKTREE_SORTS, prefs.worktreeSort),
    sessionOnly: opts.session ? true : prefs.sessionOnly === true,
    hideStale: prefs.hideStale === true,
    previewSize: forcedPreview ?? savedPreview ?? previewPercent(config.preview_size) ?? 60,
    theme: firstValid(THEMES, prefs.theme, config.theme),
    lastId: typeof prefs.lastId === "string" ? prefs.lastId : null,
    baseByProject: { ...(prefs.baseByProject ?? {}) },
    project: null,
    filter: "",
    mode: "normal",
    snapshot: { worktrees: [], agents: [], warnings: [] },
    rows: [],
    index: 0,
    previewScroll: 0,
    preview: "",
    message: "",
    loading: true,
    dialog: null,
    diff: null,
    prompts: null,
    pin: null,
    tip: true,
    pageSize: 10,
    inputId: null,
    jumpId: typeof prefs.jumpedId === "string" ? prefs.jumpedId : null,
    selected: { agents: null, worktrees: null },
    saved,
    click: null,
  };
}

/**
 * @param {State} state
 * @returns {Prefs}
 */
export function preferences(state) {
  return {
    sort: state.sort,
    agentColumns: state.agentColumns,
    worktreeColumns: state.worktreeColumns,
    worktreeSort: state.worktreeSort,
    worktreeView: state.worktreeView,
    sessionOnly: "sessionOnly" in state.saved ? state.saved.sessionOnly === true : state.sessionOnly,
    hideStale: state.hideStale,
    previewSize: "previewSize" in state.saved ? (state.saved.previewSize ?? previewPercent(state.config.preview_size) ?? 60) : state.previewSize,
    theme: state.theme,
    lastId: state.lastId,
    jumpedId: state.jumpId,
    baseByProject: { ...state.baseByProject },
  };
}

/**
 * Records a completed jump so `last` toggles between the two most recent targets.
 *
 * @param {State} state
 * @param {string} id
 */
export function recordJump(state, id) {
  if (state.jumpId !== null && state.jumpId !== id) state.lastId = state.jumpId;
  state.jumpId = id;
}

/**
 * @param {Row} row
 * @returns {number}
 */
function statusRank(row) {
  return STATUS_RANK[row.status] ?? STALE_RANK;
}

/**
 * @param {number | null | undefined} a
 * @param {number | null | undefined} b
 * @returns {number} ascending, unknown last
 */
function compareKnown(a, b) {
  const aKnown = typeof a === "number" && Number.isFinite(a);
  const bKnown = typeof b === "number" && Number.isFinite(b);
  if (aKnown && bKnown) return /** @type {number} */ (a) - /** @type {number} */ (b);
  if (aKnown) return -1;
  return bKnown ? 1 : 0;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareText(a, b) {
  const left = String(a ?? "").toLowerCase();
  const right = String(b ?? "").toLowerCase();
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** @typedef {(a: Row, b: Row) => number} Compare */

/** @type {Compare} */
const byRank = (a, b) => statusRank(a) - statusRank(b);
/** @type {Compare} */
const byElapsed = (a, b) => compareKnown(a.elapsed, b.elapsed);
/** @type {Compare} */
const byOrder = (a, b) => compareKnown(a.order, b.order);

/**
 * @param {"sessionName" | "tabName"} field
 * @returns {Compare} by name ignoring case, rows without one last
 */
const byName = (field) => (a, b) => {
  const left = nameText(a[field]);
  const right = nameText(b[field]);
  if (!left || !right) return Number(!left) - Number(!right);
  return compareText(left, right);
};

/** @type {Record<SortMode, Compare[]>} */
const AGENT_SORTS = {
  priority: [byRank, byElapsed, byOrder],
  project: [(a, b) => compareText(a.project, b.project), byRank, byElapsed, byOrder],
  recency: [byElapsed, byOrder],
  natural: [byOrder],
  session: [byName("sessionName"), byName("tabName"), byOrder],
  tab: [byName("tabName"), byName("sessionName"), byOrder],
};

/** @type {Record<WorktreeSort, Compare[]>} */
const WORKTREE_SORT_KEYS = {
  natural: [],
  age: [(a, b) => compareKnown(a.age_secs, b.age_secs)],
};

/**
 * Stable: rows that tie keep their snapshot order.
 *
 * @param {Row[]} rows
 * @param {Compare[]} keys
 * @returns {Row[]}
 */
function sortRows(rows, keys) {
  return rows
    .map((row, position) => ({ row, position }))
    .sort((a, b) => {
      for (const compare of keys) {
        const result = compare(a.row, b.row);
        if (result !== 0) return result;
      }
      return a.position - b.position;
    })
    .map((entry) => entry.row);
}

/**
 * @param {Row} row
 * @param {Tab} tab
 * @returns {string}
 */
function haystack(row, tab) {
  const fields =
    tab === "agents"
      ? [row.project, row.handle, row.branch, row.title, row.kind, row.sessionName, row.tabName]
      : [row.project, row.handle, row.branch, row.path];
  return fields.filter((field) => typeof field === "string").join("\n").toLowerCase();
}

/**
 * @param {State} state
 * @returns {Row[]}
 */
function visibleRows(state) {
  const { tab } = state;
  const terms = state.filter.toLowerCase().split(/\s+/).filter(Boolean);
  const source = (tab === "agents" ? state.snapshot.agents : state.snapshot.worktrees) ?? [];
  const rows = source.filter((row) => {
    if (tab === "agents") {
      if (state.mode === "input" && row.id === state.inputId) return true;
      if (state.sessionOnly && !row.current) return false;
      if (state.hideStale && statusRank(row) === STALE_RANK) return false;
    } else {
      if (state.project !== null && row.project !== state.project) return false;
      if (state.worktreeView === "primary" && !row.main) return false;
      if (state.worktreeView === "linked" && row.main) return false;
    }
    const text = terms.length > 0 ? haystack(row, tab) : "";
    return terms.every((term) => text.includes(term));
  });
  return sortRows(rows, tab === "agents" ? AGENT_SORTS[state.sort] : WORKTREE_SORT_KEYS[state.worktreeSort]);
}

/**
 * Recomputes `state.rows` and keeps the selection on the same row id. A selected row that is
 * filtered out or missing keeps its claim until the user acts, so it is reselected when it returns.
 *
 * @param {State} state
 */
export function updateRows(state) {
  const shown = state.rows[state.index]?.id ?? null;
  state.rows = visibleRows(state);
  const wanted = state.mode === "input" ? state.inputId : state.selected[state.tab];
  const found = wanted === null ? -1 : state.rows.findIndex((row) => row.id === wanted);
  state.index = found >= 0 ? found : Math.max(0, Math.min(state.index, state.rows.length - 1));
  const now = state.rows[state.index]?.id ?? null;
  if (state.selected[state.tab] === null) state.selected[state.tab] = now;
  if (now !== shown) state.previewScroll = 0;
}

/**
 * @param {State} state
 * @param {Snapshot} snapshot
 */
export function setSnapshot(state, snapshot) {
  state.snapshot = {
    worktrees: snapshot?.worktrees ?? [],
    agents: snapshot?.agents ?? [],
    warnings: snapshot?.warnings ?? [],
  };
  updateRows(state);
}

/**
 * @param {State} state
 * @returns {Row | null}
 */
function currentRow(state) {
  return state.rows[state.index] ?? null;
}

/**
 * Makes the row on screen the sticky selection: the user has now seen and acted on it.
 *
 * @param {State} state
 */
function adoptSelection(state) {
  state.selected[state.tab] = currentRow(state)?.id ?? null;
}

/**
 * @param {State} state
 * @param {number} index
 */
function select(state, index) {
  if (state.rows.length === 0) return;
  const next = Math.max(0, Math.min(index, state.rows.length - 1));
  if (next !== state.index) state.previewScroll = 0;
  state.index = next;
  adoptSelection(state);
}

/**
 * @param {State} state
 * @param {number} delta
 * @param {boolean} wrap
 */
function move(state, delta, wrap) {
  const count = state.rows.length;
  if (count === 0) return;
  const target = state.index + delta;
  select(state, wrap ? ((target % count) + count) % count : target);
}

/**
 * @param {State} state
 * @param {Tab} tab
 */
function setTab(state, tab) {
  if (tab !== "agents" && tab !== "worktrees") return;
  if (tab === state.tab) return;
  state.tab = tab;
  state.rows = [];
  state.index = 0;
  state.previewScroll = 0;
  updateRows(state);
}

/**
 * @param {State} state
 * @param {number} delta lines toward history when positive
 */
function scrollPreview(state, delta) {
  const pin = shownPin(state);
  if (pin) return scrollPin(pin, delta, state.previewRows ?? 1);
  const lines = state.preview === "" ? 0 : state.preview.split("\n").length;
  state.previewScroll = Math.max(0, Math.min(state.previewScroll + delta, Math.max(0, lines - 1)));
}

/**
 * @template T
 * @param {readonly T[]} list
 * @param {T} value
 * @returns {T}
 */
function cycle(list, value) {
  return list[(list.indexOf(value) + 1) % list.length];
}

/**
 * @typedef {object} Binding
 * @property {string} key event key, also what the palette sends back
 * @property {string} label
 * @property {Tab} [tab] both tabs when absent
 * @property {(state: State, row: Row | null) => string | null} [blocked] why it cannot run now
 * @property {(state: State, row: Row | null) => Effect | null | void} run
 */

/** @type {NonNullable<Binding["blocked"]>} */
const needsRow = (_state, row) => (row ? null : "Nothing selected");
/** @type {NonNullable<Binding["blocked"]>} */
const needsSession = (_state, row) => needsRow(_state, row) ?? (row?.session ? null : "No agent session");
/** @type {NonNullable<Binding["blocked"]>} */
const needsPr = (_state, row) => needsRow(_state, row) ?? (row?.pr ? null : "No pull request");
/** @type {NonNullable<Binding["blocked"]>} */
const needsRemovable = (_state, row) =>
  needsRow(_state, row) ?? (row?.main ? "This is the primary checkout. Only linked worktrees can be removed." : null);

/**
 * @param {string} type
 * @returns {Binding["run"]}
 */
const rowEffect = (type) => (_state, row) => ({ type, row });
/**
 * @param {string} type
 * @returns {Binding["run"]}
 */
const plainEffect = (type) => () => ({ type });

/**
 * @param {State} state
 * @returns {Row | null}
 */
function lastRow(state) {
  return state.snapshot.agents.find((row) => row.id === state.lastId) ?? null;
}

/**
 * @param {State} state
 * @param {number} delta
 */
function resizePreview(state, delta) {
  state.previewSize = Math.max(PREVIEW_MIN, Math.min(PREVIEW_MAX, state.previewSize + delta));
  delete state.saved.previewSize;
  state.message = `Preview: ${state.previewSize}%`;
}

/**
 * @param {State} state
 * @returns {number}
 */
function previewPage(state) {
  return Math.max(1, Math.floor((state.previewRows ?? 20) / 2));
}

/** @type {Binding[]} */
const NAVIGATION = [
  { key: "j", label: "Next row", blocked: needsRow, run: (state) => move(state, 1, true) },
  { key: "k", label: "Previous row", blocked: needsRow, run: (state) => move(state, -1, true) },
];

/** @type {Binding[]} */
const TAIL = [
  {
    key: "T",
    label: "Cycle theme",
    run: (state) => {
      state.theme = cycle(THEMES, state.theme);
      state.message = `Theme: ${state.theme}`;
    },
  },
  { key: ":", label: "Open command palette", run: plainEffect("palette") },
  { key: "?", label: "Show help", run: plainEffect("help") },
  { key: "q", label: "Quit", run: plainEffect("quit") },
];

/** @type {Binding} */
const FILTER = {
  key: "/",
  label: "Filter by name",
  run: (state) => {
    state.mode = "filter";
  },
};

/** @type {Binding} */
const SWEEP = {
  key: "R",
  label: "Sweep merged and gone worktrees",
  blocked: state => state.tab === "worktrees" && state.worktreeView === "primary" ? "Press f to show linked worktrees first" : null,
  run: plainEffect("sweep"),
};

/** @type {Binding[]} */
const BINDINGS = [
  { key: "1-9", label: "Quick jump to row", blocked: needsRow, run: () => null },
  { key: "Tab", label: "Switch to worktree view", tab: "agents", run: (state) => setTab(state, "worktrees") },
  { key: "Tab", label: "Switch to agents view", tab: "worktrees", run: (state) => setTab(state, "agents") },
  {
    key: "Backspace",
    label: "Go to last agent",
    tab: "agents",
    blocked: (state) => {
      if (state.lastId === null) return "No previous agent";
      return lastRow(state) ? null : "The previous agent is gone";
    },
    run: (state) => ({ type: "last", id: state.lastId, row: lastRow(state) }),
  },
  { key: "Enter", label: "Go to selected agent", tab: "agents", blocked: needsRow, run: rowEffect("jump") },
  { key: "Enter", label: "Jump to worktree", tab: "worktrees", blocked: needsRow, run: rowEffect("jump") },
  { key: "W", label: "Show scan warnings", run: plainEffect("warnings") },
  { key: "C", label: "Choose and reorder columns", run: plainEffect("columns") },
  { key: "d", label: "View diff", blocked: needsRow, run: rowEffect("diff") },
  { key: "o", label: "Open PR in browser", blocked: needsPr, run: rowEffect("openPr") },
  { key: "O", label: "Open PR checks in browser", blocked: needsPr, run: rowEffect("checks") },
  { key: "p", label: "Peek at agent", tab: "agents", blocked: needsSession, run: rowEffect("peek") },
  { key: "H", label: "Show prompt history", tab: "agents", blocked: needsSession, run: rowEffect("prompts") },
  { key: "s", label: "Choose sort order", tab: "agents", run: plainEffect("sort") },
  {
    key: "F",
    label: "Toggle session filter",
    tab: "agents",
    run: (state) => {
      state.sessionOnly = !state.sessionOnly;
      delete state.saved.sessionOnly;
      state.message = state.sessionOnly ? "Showing the current session" : "Showing all sessions";
      updateRows(state);
    },
  },
  {
    key: "f",
    label: "Toggle stale filter",
    tab: "agents",
    run: (state) => {
      state.hideStale = !state.hideStale;
      state.message = state.hideStale ? "Hiding stale agents" : "Showing stale agents";
      updateRows(state);
    },
  },
  {
    key: "i",
    label: "Enter input mode",
    tab: "agents",
    blocked: needsSession,
    run: (state, row) => {
      state.mode = "input";
      state.inputId = row?.id ?? null;
    },
  },
  { key: "c", label: "Commit with agent", tab: "agents", blocked: needsSession, run: rowEffect("commit") },
  { key: "m", label: "Merge with agent", tab: "agents", blocked: needsSession, run: rowEffect("merge") },
  {
    key: "f",
    label: "Cycle primary and linked worktrees",
    tab: "worktrees",
    run: (state) => {
      state.worktreeView = cycle(WORKTREE_VIEWS, state.worktreeView);
      updateRows(state);
    },
  },
  { key: "a", label: "Add worktree", tab: "worktrees", run: plainEffect("add") },
  { key: "r", label: "Remove worktree", blocked: needsRemovable, run: rowEffect("remove") },
  {
    key: "c",
    label: "Close mux window",
    tab: "worktrees",
    blocked: (state, row) => needsRow(state, row) ?? (row?.window === false ? "No open window to close. The worktree stays on disk." : null),
    run: rowEffect("close"),
  },
  { key: "b", label: "Change base branch", blocked: needsRow, run: rowEffect("base") },
  { key: "g", label: "Open remote host guide", tab: "agents", blocked: needsSession, run: rowEffect("guide") },
  { key: "X", label: "Kill selected agent", tab: "agents", blocked: needsSession, run: rowEffect("kill") },
  SWEEP,
  { key: "s", label: "Choose sort order", tab: "worktrees", run: plainEffect("sort") },
  { key: "p", label: "Switch project", tab: "worktrees", run: plainEffect("project") },
  {
    key: "Ctrl+u",
    label: "Scroll preview up",
    blocked: needsRow,
    run: (state) => scrollPreview(state, previewPage(state)),
  },
  {
    key: "Ctrl+d",
    label: "Scroll preview down",
    blocked: needsRow,
    run: (state) => scrollPreview(state, -previewPage(state)),
  },
  { key: "+", label: "Grow preview pane", run: (state) => resizePreview(state, PREVIEW_STEP) },
  { key: "-", label: "Shrink preview pane", run: (state) => resizePreview(state, -PREVIEW_STEP) },
  FILTER,
  ...NAVIGATION,
  {
    key: "x",
    label: "Hide tip",
    tab: "agents",
    blocked: (state) => (state.tip ? null : "The tip is already hidden"),
    run: (state) => {
      state.tip = false;
    },
  },
  ...TAIL,
];

/**
 * Keys that are not listed as commands.
 *
 * @type {Record<string, (state: State) => Effect | null | void>}
 */
const SILENT = {
  Down: (state) => move(state, 1, true),
  Up: (state) => move(state, -1, true),
  Home: (state) => select(state, 0),
  End: (state) => select(state, state.rows.length - 1),
  PageDown: (state) => move(state, Math.max(1, state.pageSize), false),
  PageUp: (state) => move(state, -Math.max(1, state.pageSize), false),
  "Shift+Tab": (state) => setTab(state, state.tab === "agents" ? "worktrees" : "agents"),
  "Ctrl+c": () => ({ type: "quit" }),
  Esc: (state) => {
    if (unpin(state)) return null;
    if (state.filter === "") return { type: "quit" };
    state.filter = "";
    updateRows(state);
    return null;
  },
};

/**
 * @param {State} state
 * @param {string} key
 * @returns {Binding | undefined}
 */
function findBinding(state, key) {
  return BINDINGS.find((binding) => binding.key === key && (binding.tab ?? state.tab) === state.tab);
}

/**
 * @param {string | undefined} configured
 * @returns {string} canonical event key: `Esc` or `Ctrl+<letter>`
 */
function exitKey(configured) {
  const match = /^ctrl\+([a-z])$/i.exec(String(configured ?? "").trim());
  return match ? `Ctrl+${match[1].toLowerCase()}` : "Esc";
}

/**
 * The part of an open diff the command lists read. See `Diff` in `diff.mjs`.
 *
 * @typedef {{ mode: "wip" | "review" | "patch", hunkIndex?: number, hunkCount?: number,
 *   hunkState?: string, comment?: string }} DiffView
 */
/**
 * @typedef {object} DiffBinding
 * @property {string} key a key `diffEvent` accepts
 * @property {string} label
 * @property {Array<DiffView["mode"]>} [modes] every mode when absent
 * @property {(diff: DiffView) => boolean} [blocked] true when the key would do nothing now
 */

/** @type {NonNullable<DiffBinding["blocked"]>} */
const noHunk = (diff) => !((diff.hunkCount ?? 0) > 0);
/** @type {Array<DiffView["mode"]>} */
const VIEW = ["wip", "review"];
/** @type {Array<DiffView["mode"]>} */
const PATCH = ["patch"];

/**
 * The diff view's shortcuts, in display order. `diff.mjs` handles the keys; this is their list.
 *
 * @type {DiffBinding[]}
 */
const DIFF_BINDINGS = [
  { key: "y", label: "Stage hunk", modes: PATCH, blocked: noHunk },
  { key: "n", label: "Skip hunk", modes: PATCH, blocked: noHunk },
  { key: "u", label: "Undo last staged hunk", modes: PATCH },
  { key: "s", label: "Split hunk", modes: PATCH, blocked: (diff) => noHunk(diff) || diff.hunkState === "staged" },
  { key: "o", label: "Add comment", modes: PATCH, blocked: noHunk },
  {
    key: "j",
    label: "Next hunk",
    modes: PATCH,
    blocked: (diff) => (diff.hunkIndex ?? 0) + 1 >= (diff.hunkCount ?? 0),
  },
  { key: "k", label: "Previous hunk", modes: PATCH, blocked: (diff) => (diff.hunkIndex ?? 0) <= 0 },
  { key: "j", label: "Scroll down one line", modes: VIEW },
  { key: "k", label: "Scroll up one line", modes: VIEW },
  { key: "Ctrl+d", label: "Scroll down one page" },
  { key: "Ctrl+u", label: "Scroll up one page" },
  { key: "Tab", label: "Switch to review diff", modes: ["wip"] },
  { key: "Tab", label: "Switch to WIP diff", modes: ["review"] },
  { key: "a", label: "Enter patch mode", modes: ["wip"] },
  { key: "c", label: "Commit with agent", modes: VIEW },
  { key: "m", label: "Merge with agent", modes: VIEW },
  { key: ":", label: "Open command palette" },
  { key: "?", label: "Show help" },
  { key: "q", label: "Close diff", modes: VIEW },
  { key: "q", label: "Exit patch mode", modes: PATCH },
  { key: "Ctrl+c", label: "Quit" },
];

/**
 * @param {State} state
 * @param {boolean} all also list shortcuts that cannot run now
 * @returns {Command[]}
 */
function listCommands(state, all) {
  const diff = /** @type {DiffView | null} */ (state.diff);
  if (diff) {
    if (diff.comment !== undefined) {
      return [
        { key: "Enter", label: "Send comment" },
        { key: "Esc", label: "Cancel comment" },
      ];
    }
    return DIFF_BINDINGS.filter(
      (binding) => (binding.modes?.includes(diff.mode) ?? true) && (all || !binding.blocked?.(diff)),
    ).map(({ key, label }) => ({ key, label }));
  }
  if (state.mode === "input") {
    return [{ key: exitKey(state.config.input_exit_key), label: "Exit input mode" }];
  }
  if (state.mode === "filter") {
    return [
      { key: "Enter", label: "Apply filter" },
      { key: "Esc", label: "Clear filter" },
    ];
  }
  const row = currentRow(state);
  return BINDINGS.filter(
    (binding) => (binding.tab ?? state.tab) === state.tab && (all || !binding.blocked?.(state, row)),
  ).map(({ key, label }) => ({ key, label }));
}

/**
 * Shortcuts that would do something right now, in display order, for the palette and footer.
 * While a diff is open these are the diff's shortcuts.
 *
 * @param {State} state
 * @returns {Command[]}
 */
export function commands(state) {
  return listCommands(state, false);
}

/**
 * Every shortcut of the current view for the help dialog, including the ones that cannot run now,
 * such as row commands in an empty table.
 *
 * @param {State} state
 * @returns {Command[]}
 */
export function helpCommands(state) {
  return listCommands(state, true);
}

/**
 * @param {string} key
 * @returns {boolean} a single printable character
 */
function isLiteral(key) {
  return typeof key === "string" && [...key].length === 1 && key.replace(CONTROL_CHARS, "") !== "";
}

/**
 * @param {State} state
 * @param {string} key
 * @returns {Effect | null}
 */
function normalKey(state, key) {
  state.message = "";
  adoptSelection(state);

  if (/^[1-9]$/.test(key)) {
    const index = Number(key) - 1;
    if (index >= state.rows.length) return null;
    select(state, index);
    return { type: "jump", row: currentRow(state) };
  }

  const silent = Object.hasOwn(SILENT, key) ? SILENT[key] : undefined;
  if (silent) return silent(state) ?? null;

  const binding = findBinding(state, key);
  if (!binding) return null;
  const row = currentRow(state);
  const reason = binding.blocked?.(state, row);
  if (reason) {
    state.message = reason;
    return null;
  }
  return binding.run(state, row) ?? null;
}

/**
 * @param {State} state
 */
function leaveFilter(state) {
  state.mode = "normal";
  adoptSelection(state);
}

/**
 * @param {State} state
 * @param {Event} event
 * @returns {Effect | null}
 */
function filterEvent(state, event) {
  if (event.type === "paste") {
    state.filter += String(event.text ?? "").replace(CONTROL_CHARS, " ");
    updateRows(state);
    return null;
  }
  if (event.type !== "key") return null;
  const { key } = event;
  switch (key) {
    case "Ctrl+c":
      return { type: "quit" };
    case "Enter":
      leaveFilter(state);
      return null;
    case "Esc":
      state.filter = "";
      updateRows(state);
      leaveFilter(state);
      return null;
    case "Down":
    case "Ctrl+n":
      move(state, 1, true);
      return null;
    case "Up":
    case "Ctrl+p":
      move(state, -1, true);
      return null;
    case "Backspace":
      if (state.filter === "") {
        leaveFilter(state);
        return null;
      }
      state.filter = [...state.filter].slice(0, -1).join("");
      break;
    case "Ctrl+u":
      state.filter = "";
      break;
    case "Ctrl+w":
      state.filter = state.filter.replace(/\S*\s*$/, "");
      break;
    default:
      if (!isLiteral(key)) return null;
      state.filter += key;
  }
  updateRows(state);
  return null;
}

/**
 * @param {State} state
 */
function leaveInput(state) {
  state.mode = "normal";
  state.inputId = null;
  updateRows(state);
  adoptSelection(state);
}

/**
 * @param {State} state
 * @param {Event} event
 * @returns {Effect | null}
 */
function inputEvent(state, event) {
  if (event.type === "key" && event.key === exitKey(state.config.input_exit_key)) {
    leaveInput(state);
    return null;
  }
  const row = state.snapshot.agents.find((agent) => agent.id === state.inputId) ?? null;
  if (!row) {
    state.message = "The input target is not available";
    return null;
  }
  return { type: "input", event, row };
}

/**
 * The topmost hit under a mouse event: later hits are drawn over earlier ones.
 *
 * @param {Hit[] | null | undefined} hits
 * @param {{ x: number, y: number }} event
 * @returns {Hit | undefined}
 */
export function hitAt(hits, event) {
  if (!Array.isArray(hits)) return undefined;
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const hit = hits[i];
    if (event.x >= hit.x && event.x < hit.x + hit.w && event.y >= hit.y && event.y < hit.y + hit.h) return hit;
  }
  return undefined;
}

/**
 * @param {State} state
 * @param {Extract<Event, { type: "mouse" }>} event
 * @param {Hit[]} hits
 * @returns {Effect | null}
 */
function mouseEvent(state, event, hits) {
  const hit = hitAt(hits, event);

  if (event.button === "up" || event.button === "down") {
    const towardHistory = event.button === "up";
    if (hit?.action === "preview") scrollPreview(state, towardHistory ? WHEEL_LINES : -WHEEL_LINES);
    else if (state.mode !== "input") move(state, towardHistory ? -1 : 1, false);
    return null;
  }

  if (state.mode === "input" || !hit) return null;
  if (state.mode === "filter") leaveFilter(state);

  if (hit.action === "row") {
    const index = /** @type {number} */ (hit.value);
    if (!Number.isInteger(index) || index < 0 || index >= state.rows.length) return null;
    state.message = "";
    select(state, index);
    const row = currentRow(state);
    if (event.button === "right") {
      state.click = null;
      return { type: "menu", row };
    }
    const time = event.time ?? Date.now();
    const previous = state.click;
    if (previous && row && previous.id === row.id && time - previous.time <= DOUBLE_CLICK_MS) {
      state.click = null;
      return { type: "jump", row };
    }
    state.click = row ? { id: row.id, time } : null;
    return null;
  }

  state.click = null;
  if (event.button !== "left") return null;
  if (hit.action === "tab") {
    state.message = "";
    setTab(state, /** @type {Tab} */ (hit.value));
    return null;
  }
  if (hit.action === "key" && typeof hit.value === "string") return normalKey(state, hit.value);
  return null;
}

/**
 * Applies one event to the normal, filter or input view and returns at most one Effect for the
 * runtime to run. Dialog and diff events are routed by the runtime, not here.
 *
 * @param {State} state
 * @param {Event} event
 * @param {Hit[]} [hits] from the last render
 * @returns {Effect | null}
 */
export function handleEvent(state, event, hits = []) {
  if (!event || typeof event !== "object") return null;
  if (event.type === "mouse") return mouseEvent(state, event, hits);
  if (state.mode === "input") return inputEvent(state, event);
  if (state.mode === "filter") return filterEvent(state, event);
  if (event.type !== "key") return null;
  return normalKey(state, event.key);
}
