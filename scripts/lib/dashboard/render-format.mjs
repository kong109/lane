import { PLAIN, clean } from "./render-text.mjs";

/**
 * How the facts of a dashboard row become styled text. Tables, panels and the
 * diff title all read rows through these functions.
 *
 * @typedef {import("./render-text.mjs").Style} Style
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-text.mjs").Color} Color
 * @typedef {import("./render-theme.mjs").Palette} Palette
 * @typedef {import("./render-theme.mjs").Icons} Icons
 * @typedef {import("./render-canvas.mjs").Canvas} Canvas
 * @typedef {import("../dashboard-table.mjs").DashboardRow} DashboardRow
 *
 * @typedef {object} RowExtras
 * @property {string} id
 * @property {string | null} [title]
 * @property {number | null} [elapsed] seconds since the last status change
 * @property {boolean} [current] the row belongs to the current session
 * @property {number} [order] window ordinal
 * @property {string | null} [base]
 * @property {string | null} [prompt]
 * @property {string} [sessionName]
 * @property {string} [tabName]
 * @property {{ added: number, deleted: number, branchAdded: number, branchDeleted: number, gone: boolean } | null} [git]
 * @property {{ number: number, title: string, url: string, state: "OPEN" | "CLOSED" | "MERGED", checks: "pending" | "pass" | "fail" | null, issues: string } | null} [pr]
 * @typedef {DashboardRow & RowExtras} Row
 *
 * @typedef {object} Dialog
 * @property {string} kind
 * @property {string} [title]
 * @property {string[]} [lines] text above the list
 * @property {string[]} [items] the scrollable list
 * @property {number} [index] selected item
 * @property {string} [query] filter text, when the dialog has a filter
 * @property {string} [footer]
 * @property {number} [x] where a context menu opens
 * @property {number} [y]
 *
 * @typedef {object} Diff
 * @property {"wip" | "review" | "patch"} mode
 * @property {string[]} lines raw diff text, or text carrying SGR colors
 * @property {Array<{ path: string, line: number }>} [files]
 * @property {number} [scroll]
 * @property {number} [added]
 * @property {number} [deleted]
 * @property {number} [hunkIndex]
 * @property {number} [hunkCount]
 * @property {string | null} [comment] the comment being typed, in patch mode
 * @property {boolean} [loading]
 * @property {Row} [row] worktree whose changes are open
 * @property {string | null} [base] resolved review branch
 * @property {string} [title] replaces the title derived from the selected row
 * @property {string} [file] the file of the current hunk, in patch mode
 * @property {boolean} [canUndo] false when no hunk has been staged yet
 *
 * @typedef {object} State
 * @property {Record<string, any>} [config]
 * @property {"agents" | "worktrees"} tab
 * @property {string} [sort]
 * @property {string[] | null} [agentColumns]
 * @property {string[] | null} [worktreeColumns]
 * @property {string} [worktreeSort]
 * @property {"both" | "primary" | "linked"} [worktreeView]
 * @property {boolean} [sessionOnly]
 * @property {boolean} [hideStale]
 * @property {number} [previewSize]
 * @property {string} [theme]
 * @property {string | null} [project]
 * @property {string} [filter]
 * @property {"normal" | "input" | "filter"} [mode]
 * @property {string | null} [inputId]
 * @property {Row[]} rows
 * @property {number} index
 * @property {number} [previewScroll] lines scrolled up from the tail
 * @property {string | null} [preview]
 * @property {string} [message]
 * @property {boolean} [loading]
 * @property {Dialog | null} [dialog]
 * @property {import("./prompt-overlay.mjs").PromptOverlay | null} [prompts]
 * @property {Diff | null} [diff]
 * @property {number} [spinner] animation frame; derived from the clock when absent
 * @property {boolean} [agentShortcodes]
 * @property {ReadonlyMap<string, string>} [agentArt] agent kind to PNG, for the logos the terminal can draw
 *
 * @typedef {{ x: number, y: number, w: number, h: number, iconX?: number, action: "row" | "tab" | "key" | "preview" | "file" | "item", value?: number | string }} Hit
 *
 * @typedef {object} Frame everything one render pass shares
 * @property {State} state
 * @property {Canvas} canvas
 * @property {Palette} palette
 * @property {Icons} icons
 * @property {string} spinner the current spinner glyph
 * @property {Hit[]} hits
 */

/**
 * @param {Color} color
 * @param {Style} [extra]
 * @returns {Style}
 */
export function fg(color, extra) {
  return { fg: color, ...extra };
}

/**
 * Keep the cursor near the middle of a window over a list.
 *
 * @param {number} cursor
 * @param {number} total
 * @param {number} visible
 * @returns {number} index of the first visible entry
 */
export function scrollWindow(cursor, total, visible) {
  if (total <= visible) return 0;
  return Math.max(0, Math.min(cursor - Math.floor(visible / 2), total - visible));
}

/**
 * @param {string} path
 * @returns {string}
 */
function basename(path) {
  return String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

/**
 * @param {Row} row
 * @returns {boolean}
 */
export function isRemote(row) {
  return Boolean(row.host) && row.host !== "local";
}

/**
 * The name an agent row goes by: its lane handle, or the branch of a main checkout.
 *
 * @param {Row} row
 * @returns {string}
 */
export function agentName(row) {
  const name = row.main ? (row.branch ?? row.handle) : (row.handle ?? row.branch);
  return clean(name ?? basename(row.path));
}

/**
 * The worktree column of the worktrees tab: the handle, with the branch when
 * the two differ.
 *
 * @param {Row} row
 * @returns {string}
 */
export function worktreeLabel(row) {
  const handle = clean(row.handle ?? basename(row.path));
  const branch = row.branch === null || row.branch === undefined ? null : clean(row.branch);
  if (row.main && (!handle || handle === clean(basename(row.project)))) return branch ?? handle;
  return branch !== null && branch !== handle ? `${handle} →${branch}` : handle;
}

/**
 * @param {number} secs
 * @returns {string} such as `<1m`, `5m`, `2h`, `3d`, `1w`, `2mo`, `1y`
 */
export function compactAge(secs) {
  const days = Math.floor(secs / 86_400);
  if (days >= 365) return `${Math.floor(days / 365)}y`;
  if (days >= 30) return `${Math.floor(days / 30)}mo`;
  if (days >= 7) return `${Math.floor(days / 7)}w`;
  if (days > 0) return `${days}d`;
  if (secs >= 3600) return `${Math.floor(secs / 3600)}h`;
  if (secs >= 60) return `${Math.floor(secs / 60)}m`;
  return "<1m";
}

/**
 * Elapsed time as a clock. Color tracks age, and zero-valued units recede.
 *
 * @param {number | null | undefined} secs
 * @param {Palette} palette
 * @returns {Span[]}
 */
export function elapsedSpans(secs, palette) {
  if (typeof secs !== "number" || !Number.isFinite(secs) || secs < 0) return [["-", fg(palette.dimmed, { dim: true })]];
  /** @type {Style} */
  let base = fg(palette.accent, { dim: true });
  if (secs < 5 * 60) base = fg(palette.success);
  else if (secs < 60 * 60) base = fg(palette.warning);
  const inactive = { ...base, dim: true };
  const total = Math.floor(secs);
  const [hours, minutes, seconds] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60].map((unit) =>
    String(unit).padStart(2, "0"),
  );
  return [
    [hours, hours === "00" ? inactive : base],
    [":", inactive],
    [minutes, minutes === "00" ? inactive : base],
    [":", inactive],
    [seconds, base],
  ];
}

/**
 * Join span groups with a single unstyled space.
 *
 * @param {Span[][]} groups
 * @returns {Span[]}
 */
function spaced(groups) {
  return groups.flatMap((group, index) => (index > 0 ? [/** @type {Span} */ ([" ", PLAIN]), ...group] : group));
}

/**
 * The Git column: base branch, branch totals, then uncommitted work. Branch
 * totals are history and recede; uncommitted counts are live and stay bright.
 *
 * @param {Row} row
 * @param {Frame} frame
 * @returns {Span[]}
 */
export function gitSpans(row, frame) {
  const { palette, icons, state } = frame;
  const git = row.git;
  if (!git) return [[state.loading ? frame.spinner : "-", fg(palette.dimmed)]];

  /** @type {Span[][]} */
  const groups = [];
  const base = clean(row.base);
  if (base && base !== "main" && base !== "master") groups.push([[`→${base}`, fg(palette.dimmed)]]);

  const dirty = git.added > 0 || git.deleted > 0 || row.clean === false;
  const allUncommitted = git.added === git.branchAdded && git.deleted === git.branchDeleted;
  if (!(dirty && allUncommitted)) {
    if (git.branchAdded > 0) groups.push([[`+${git.branchAdded}`, fg(palette.success, { dim: true })]]);
    if (git.branchDeleted > 0) groups.push([[`-${git.branchDeleted}`, fg(palette.danger, { dim: true })]]);
  }
  if (dirty) {
    groups.push([[icons.diff, fg(palette.accent)]]);
    if (git.added > 0) groups.push([[`+${git.added}`, fg(palette.success)]]);
    if (git.deleted > 0) groups.push([[`-${git.deleted}`, fg(palette.danger)]]);
  }
  if (git.gone) groups.push([["gone", fg(palette.warning, { dim: true })]]);

  return groups.length > 0 ? spaced(groups) : [["-", fg(palette.dimmed)]];
}

/**
 * @param {Row} row
 * @param {Palette} palette
 * @param {Icons} icons
 * @returns {{ icon: string, color: Color }}
 */
export function prState(row, palette, icons) {
  switch (row.pr?.state) {
    case "OPEN":
      return { icon: icons.prOpen, color: palette.success };
    case "MERGED":
      return { icon: icons.prMerged, color: palette.accent };
    case "CLOSED":
      return { icon: icons.prClosed, color: palette.danger };
    default:
      return { icon: "?", color: palette.dimmed };
  }
}

/**
 * The PR column: number, state, then the state of its checks.
 *
 * @param {Row} row
 * @param {Frame} frame
 * @returns {Span[]}
 */
export function prSpans(row, frame) {
  const { palette, icons } = frame;
  const pr = row.pr;
  if (!pr) return [["-", fg(palette.dimmed)]];
  const { icon, color } = prState(row, palette, icons);
  /** @type {Span[]} */
  const spans = [
    [`#${clean(pr.number)} `, fg(color)],
    [icon, fg(color)],
  ];
  if (pr.checks === "pass") spans.push([" ", PLAIN], [icons.checkPass, fg(palette.success)]);
  else if (pr.checks === "fail") spans.push([" ", PLAIN], [icons.checkFail, fg(palette.danger)]);
  else if (pr.checks === "pending") spans.push([" ", PLAIN], [frame.spinner, fg(palette.accent)]);
  return spans;
}

/**
 * @param {Row["status"]} status
 * @param {Frame} frame
 * @returns {{ icon: string, color: Color } | null}
 */
function statusIcon(status, { palette, icons }) {
  switch (status) {
    case "working":
      return { icon: icons.working, color: palette.info };
    case "waiting":
      return { icon: icons.waiting, color: palette.accent };
    case "done":
      return { icon: icons.done, color: palette.success };
    case "stalled":
      return { icon: icons.stalled, color: palette.warning };
    default:
      return null;
  }
}

/**
 * The Status column of an agent row.
 *
 * @param {Row} row
 * @param {Frame} frame
 * @returns {Span[]}
 */
export function statusSpans(row, frame) {
  const status = statusIcon(row.status, frame);
  const dimmed = fg(frame.palette.dimmed);
  if (!status) return [["-", dimmed]];
  if (row.stale) {
    return [
      [status.icon, dimmed],
      [` ${frame.icons.asleep}`, dimmed],
    ];
  }
  /** @type {Span[]} */
  const spans = [[status.icon, fg(status.color)]];
  if (row.status === "working") spans.push([` ${frame.spinner}`, fg(status.color)]);
  return spans;
}

/**
 * The agent summary of a worktree row.
 *
 * @param {Row} row
 * @param {Frame} frame
 * @param {"cell" | "detail"} form a table cell pads its icon; a detail line does not
 * @returns {Span[]}
 */
export function agentSummarySpans(row, frame, form) {
  const status = statusIcon(row.status, frame);
  if (!status) return form === "cell" ? [["-", fg(frame.palette.dimmed)]] : [];
  const style = fg(status.color);
  const pad = form === "cell" ? " " : "";
  if (row.status === "working") return [[status.icon, style], [` ${frame.spinner}${pad}`, style]];
  return pad ? [[status.icon, style], [pad, style]] : [[status.icon, style]];
}
