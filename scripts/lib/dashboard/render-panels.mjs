import { agentName, agentSummarySpans, fg, isRemote, prState, worktreeLabel } from "./render-format.mjs";
import { PLAIN, clean, parseAnsi, takeWidthEnd, textWidth, truncate } from "./render-text.mjs";

/**
 * The parts of the dashboard around the table: the tab header, the preview of
 * the selected agent, and the details and log of the selected worktree.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").Row} Row
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-text.mjs").Style} Style
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 */

const INFO_WIDTH = 40;
const LABEL_WIDTH = 8;

/** @type {Record<string, string>} */
const RECORD_LABELS = { foreign: "managed elsewhere", forgotten: "forgotten", untracked: "no record" };

/**
 * @param {Frame} frame
 * @returns {Row | undefined}
 */
function selectedRow({ state }) {
  return Array.isArray(state.rows) ? state.rows[state.index] : undefined;
}

/**
 * Draw the tab line and the rule under it.
 *
 * @param {Frame} frame
 * @param {Rect} area two rows
 */
export function drawTabs(frame, area) {
  const { state, canvas, palette } = frame;
  const active = fg(palette.header, { bold: true });
  const inactive = fg(palette.dimmed);
  const worktrees = state.tab === "worktrees";
  const right = area.x + area.w;

  /** @type {Array<{ tab: string, label: string }>} */
  const tabs = [
    { tab: "agents", label: "Agents" },
    { tab: "worktrees", label: "Worktrees" },
  ];
  let x = area.x + 2;
  tabs.forEach(({ tab, label }, at) => {
    if (at > 0) x = canvas.text(x, area.y, " │ ", fg(palette.border), right);
    const end = canvas.text(x, area.y, label, (tab === "worktrees") === worktrees ? active : inactive, right);
    if (end > x) frame.hits.push({ x, y: area.y, w: end - x, h: 1, action: "tab", value: tab });
    x = end;
  });

  /** @type {Span[]} */
  const status = [];
  if (worktrees) {
    const view = state.worktreeView === "linked" ? "Linked only" : state.worktreeView === "primary" ? "Primary only" : "Both";
    const start = x + 3;
    x = canvas.spans(start, area.y, [["f ", inactive], [view, fg(palette.accent)]], right);
    if (x > start) frame.hits.push({ x: start, y: area.y, w: x - start, h: 1, action: "key", value: "f" });
  }
  if (right - x >= 13 && state.mode === "normal") {
    const start = x + 3;
    x = canvas.spans(start, area.y, [["C ", inactive], ["Columns", fg(palette.text)]], right);
    frame.hits.push({ x: start, y: area.y, w: x - start, h: 1, action: "key", value: "C" });
  }
  if (state.project) status.push(["project ", fg(palette.dimmed)], [clean(state.project), fg(palette.accent)]);
  if (state.loading) status.push([`${status.length > 0 ? "  " : ""}${frame.spinner}`, fg(palette.dimmed)]);
  const statusWidth = status.reduce((sum, [value]) => sum + textWidth(value), 0);
  if (statusWidth > 0 && right - statusWidth - 2 > x + 1) canvas.spans(right - statusWidth - 2, area.y, status, right);

  canvas.text(area.x, area.y + 1, "─".repeat(Math.max(0, area.w)), fg(palette.border), right);
}

/**
 * Draw lines inside a bordered panel.
 *
 * @param {Frame} frame
 * @param {Rect} area the panel, border included
 * @param {Span[][]} lines
 */
function drawBody(frame, area, lines) {
  const limit = area.x + area.w - 1;
  for (let row = 0; row < Math.min(lines.length, area.h - 2); row += 1) {
    frame.canvas.spans(area.x + 1, area.y + 1 + row, lines[row], limit);
  }
}

/**
 * @param {Frame} frame
 * @param {Rect} area
 * @param {string} title
 * @param {Span[][]} lines
 */
function drawPanel(frame, area, title, lines) {
  const { palette } = frame;
  frame.canvas.box(area, { style: fg(palette.border), title: [[title, fg(palette.header, { bold: true })]] });
  drawBody(frame, area, lines);
}

/**
 * Draw the captured output of the selected agent, pinned to its tail unless
 * the user scrolled back.
 *
 * @param {Frame} frame
 * @param {Rect} area
 * @returns {number} lines of output the panel shows
 */
export function drawPreview(frame, area) {
  const { state, canvas, palette } = frame;
  const selected = selectedRow(frame);
  const input = state.mode === "input";
  const paused = input && state.inputId && selected?.id !== state.inputId;
  const row = paused ? null : selected;
  const inner = Math.max(0, area.h - 2);
  if (area.w < 2 || area.h < 2) return inner;

  let name = row ? agentName(row) : "";
  if (row && isRemote(row) && !input) name = `${name} · ${clean(row.host)}`;
  let title = row ? ` Preview: ${name} ` : " Preview ";
  if (input) title = paused ? " INPUT PAUSED " : ` INPUT: ${name} `;
  const accent = input ? palette.success : palette.border;

  /** @type {Span[] | undefined} */
  let right;
  if (row?.pr?.checks === "fail") right = [[` ${frame.icons.checkFail} checks failing `, fg(palette.danger)]];
  else if (row?.pr?.checks === "pending") right = [[` ${frame.spinner} checks pending `, fg(palette.dimmed)]];

  canvas.box(area, {
    style: fg(accent),
    title: [[title, input ? fg(palette.success, { bold: true }) : fg(palette.header)]],
    right: right && textWidth(title) + textWidth(right[0][0]) + 2 <= area.w ? right : undefined,
  });

  /** @type {Span[][]} */
  let lines;
  if (!row) lines = [[["(no agent selected)", PLAIN]]];
  else if (typeof state.preview !== "string") lines = [[["(pane not available)", PLAIN]]];
  else if (state.preview.trim() === "") lines = [[["(empty output)", PLAIN]]];
  else lines = parseAnsi(state.preview.trimEnd());

  const tail = Math.max(0, lines.length - inner);
  const back = Math.max(0, Math.floor(Number(state.previewScroll) || 0));
  const start = Math.max(0, tail - back);
  drawBody(frame, area, lines.slice(start, start + inner));
  frame.hits.push({ ...area, action: "preview" });
  return inner;
}

/**
 * @param {Frame} frame
 * @param {string} label
 * @param {Span[]} value
 * @returns {Span[]}
 */
function field(frame, label, value) {
  return [[label.padEnd(LABEL_WIDTH), fg(frame.palette.dimmed)], ...value];
}

/**
 * @param {Frame} frame
 * @param {number} added
 * @param {number} deleted
 * @param {string} note
 * @returns {Span[]}
 */
function countSpans({ palette }, added, deleted, note) {
  /** @type {Span[]} */
  const spans = [];
  if (added > 0) spans.push([`+${added}`, fg(palette.success)]);
  if (added > 0 && deleted > 0) spans.push([" ", fg(palette.text)]);
  if (deleted > 0) spans.push([`-${deleted}`, fg(palette.danger)]);
  spans.push([` ${note}`, fg(palette.dimmed)]);
  return spans;
}

/**
 * The details of a worktree: branch, base, changes, pull request, agent, window.
 *
 * @param {Frame} frame
 * @param {Row} row
 * @param {number} width inner width of the panel
 * @returns {Span[][]}
 */
function infoLines(frame, row, width) {
  const { palette, icons } = frame;
  const text = fg(palette.text);
  const dimmed = fg(palette.dimmed);
  /** @type {Span[][]} */
  const lines = [field(frame, "Branch", [[clean(row.branch ?? "(detached)"), text]])];
  if (isRemote(row)) lines.push(field(frame, "Host", [[clean(row.host), text]]));

  if (row.main) {
    lines.push(field(frame, "Type", [["primary checkout", dimmed]]));
    const path = clean(row.path);
    const space = width - LABEL_WIDTH;
    const shown = textWidth(path) > space ? "…" + takeWidthEnd(path, space - 1) : path;
    lines.push(field(frame, "Path", [[shown, text]]));
  }
  const git = row.git;
  if (git) {
    lines.push(field(frame, "Base", [[clean(row.base) || "main", text]]));
    if (git.branchAdded > 0 || git.branchDeleted > 0) {
      lines.push(field(frame, "Diff", countSpans(frame, git.branchAdded, git.branchDeleted, "committed")));
    }
    if (git.added > 0 || git.deleted > 0) lines.push(field(frame, "", countSpans(frame, git.added, git.deleted, "uncommitted")));
    if (git.gone) lines.push(field(frame, "", [["upstream gone", fg(palette.warning)]]));
  }

  if (row.merged && !row.main) {
    const merged = row.merged === "unmerged" ? dimmed : fg(palette.success);
    lines.push(field(frame, "Merged", [[row.merged === "unmerged" ? "no" : clean(row.merged), merged]]));
  }

  const pr = row.pr;
  if (pr) {
    const { icon, color } = prState(row, palette, icons);
    /** @type {Span[]} */
    const summary = [
      [`#${clean(pr.number)} `, fg(color)],
      [icon, fg(color)],
    ];
    if (pr.checks === "pass") summary.push([" ", text], [icons.checkPass, fg(palette.success)]);
    else if (pr.checks === "fail") summary.push([" ", text], [icons.checkFail, fg(palette.danger)]);
    else if (pr.checks === "pending") summary.push([" ", text], [frame.spinner, fg(palette.accent)]);
    lines.push(field(frame, "PR", summary));
    lines.push(field(frame, "", [[truncate(clean(pr.title), width - LABEL_WIDTH), fg(color)]]));
    if (pr.issues) lines.push(field(frame, "", [[truncate(clean(pr.issues), width - LABEL_WIDTH), dimmed]]));
  }

  const agent = agentSummarySpans(row, frame, "detail");
  if (agent.length > 0) lines.push(field(frame, "Agent", agent));
  lines.push(field(frame, "Mux", [row.window ? ["● active", fg(palette.success)] : ["- none", dimmed]]));

  const flags = [row.kept && "keep", row.stale && "stale"].filter(Boolean).join(", ");
  if (flags) lines.push(field(frame, "Flags", [[flags, dimmed]]));
  if (!row.main && Object.hasOwn(RECORD_LABELS, row.record)) lines.push(field(frame, "Record", [[RECORD_LABELS[row.record], dimmed]]));
  return lines;
}

/**
 * One line of `git log`: colored output from git, or plain hash, date and
 * subject separated by tabs.
 *
 * @param {Frame} frame
 * @param {string} line
 * @returns {Span[]}
 */
function logLine({ palette }, line) {
  const parts = line.split("\t");
  if (line.includes("\x1b") || parts.length < 3) return parseAnsi(line, fg(palette.text))[0];
  return [
    [parts[0], fg(palette.accent)],
    [`  ${parts[1]}`, fg(palette.dimmed)],
    [`  ${parts.slice(2).join(" ")}`, fg(palette.text)],
  ];
}

/**
 * Draw the details of the selected worktree beside its recent commits. On a
 * narrow panel the details take a smaller share, and the log yields first.
 *
 * @param {Frame} frame
 * @param {Rect} area
 * @returns {number} lines of the log the panel shows
 */
export function drawWorktreePreview(frame, area) {
  const { state } = frame;
  const row = selectedRow(frame);
  const infoWidth = Math.min(area.w, area.w >= INFO_WIDTH * 2 ? INFO_WIDTH : Math.max(24, Math.floor(area.w * 0.45)));
  const info = { ...area, w: infoWidth };
  const log = { ...area, x: area.x + infoWidth, w: area.w - infoWidth };

  if (row) drawPanel(frame, info, ` ${worktreeLabel({ ...row, branch: null })} `, infoLines(frame, row, info.w - 2));
  else drawPanel(frame, info, " Info ", [[["(no worktree selected)", PLAIN]]]);

  const text = row && typeof state.preview === "string" ? state.preview.trimEnd() : "";
  drawPanel(frame, log, " Git Log ", text === "" ? [] : text.split("\n").map((line) => logLine(frame, line)));
  frame.hits.push({ ...area, action: "preview" });
  return Math.max(0, area.h - 2);
}
