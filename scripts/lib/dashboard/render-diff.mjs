import { agentName, fg, scrollWindow } from "./render-format.mjs";
import { drawCommentPrompt, drawHints, drawStatus } from "./render-footer.mjs";
import { PLAIN, clean, parseAnsi, stripAnsi, takeWidthEnd, textWidth } from "./render-text.mjs";

/**
 * The diff view: a scrolling diff with a file list beside it, and patch mode,
 * which shows one hunk at a time.
 *
 * @typedef {import("./render-format.mjs").Frame} Frame
 * @typedef {import("./render-format.mjs").Diff} Diff
 * @typedef {import("./render-footer.mjs").Hint} Hint
 * @typedef {import("./render-text.mjs").Span} Span
 * @typedef {import("./render-text.mjs").Style} Style
 * @typedef {import("./render-canvas.mjs").Rect} Rect
 * @typedef {{ path: string, line: number, kind: "A" | "D" | "M", added: number, removed: number }} FileEntry
 */

const MIN_DIFF_WIDTH = 40;
const MIN_SIDEBAR_WIDTH = 16;

const EMPTY = {
  wip: "No uncommitted changes",
  review: "No commits on this branch yet",
  patch: "No hunks left to stage",
};

/**
 * @param {string[]} lines raw lines, colors removed
 * @returns {{ added: number, removed: number }}
 */
function countChanges(lines) {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

/**
 * Describe each file of the diff from the lines it spans.
 *
 * @param {Diff} diff
 * @param {string[]} raw
 * @returns {FileEntry[]}
 */
function fileEntries(diff, raw) {
  const files = (Array.isArray(diff.files) ? diff.files : []).filter((file) => file && Number.isFinite(file.line));
  return files.map((file, at) => {
    const span = raw.slice(file.line, files[at + 1]?.line ?? raw.length);
    /** @type {FileEntry["kind"]} */
    let kind = "M";
    if (span.some((line) => line.startsWith("new file mode"))) kind = "A";
    else if (span.some((line) => line.startsWith("deleted file mode"))) kind = "D";
    return { path: clean(file.path), line: file.line, kind, ...countChanges(span) };
  });
}

/**
 * One line of a diff. A line that carries its own colors keeps them; a raw
 * line is colored by its marker.
 *
 * @param {Frame} frame
 * @param {string} line
 * @returns {Span[]}
 */
function diffLine({ palette }, line) {
  if (line.includes("\x1b")) return parseAnsi(line).flat();
  /** @type {Style} */
  let style = PLAIN;
  if (/^(diff |\+\+\+|---)/.test(line)) style = fg(palette.text, { bold: true });
  else if (line.startsWith("+")) style = fg(palette.success);
  else if (line.startsWith("-")) style = fg(palette.danger);
  else if (line.startsWith("@@")) style = fg(palette.info);
  else if (/^(index |new file mode|deleted file mode|similarity index|rename |old mode|new mode)/.test(line)) {
    style = fg(palette.dimmed);
  }
  return [[line, style]];
}

/**
 * @param {Frame} frame
 * @param {number} added
 * @param {number} removed
 * @returns {Span[]}
 */
function statSpans({ palette }, added, removed) {
  return [
    [`+${added}`, fg(palette.success)],
    [" ", PLAIN],
    [`-${removed}`, fg(palette.danger)],
    [" ", PLAIN],
  ];
}

/**
 * @param {Frame} frame
 * @param {Diff} diff
 * @returns {string}
 */
function diffTitle(frame, diff) {
  if (typeof diff.title === "string" && diff.title !== "") return clean(diff.title);
  const row = diff.row ?? frame.state.rows?.[frame.state.index];
  const host = row?.host && row.host !== "local" ? clean(row.host) + "/" : "";
  const name = row ? host + agentName(row) : "";
  if (diff.mode === "review") return `Review: ${name} → ${clean(diff.base ?? row?.base) || "main"}`;
  return `WIP: ${name}`;
}

/**
 * The file a hunk belongs to, read from its headers.
 *
 * @param {string[]} raw
 * @returns {string}
 */
function hunkFile(raw) {
  for (const line of raw) {
    const match = /^\+\+\+ (?:b\/)?(.+)$/.exec(line) ?? /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (match && match[1] !== "/dev/null") return match[1];
  }
  return "";
}

/**
 * @param {Frame} frame
 * @param {Rect} area
 * @param {FileEntry[]} files
 * @param {number} current index of the file at the top of the diff
 */
function drawFiles(frame, area, files, current) {
  const { canvas, palette, hits } = frame;
  canvas.box(area, {
    style: fg(palette.dimmed),
    title: [[` Files (${files.length}) `, fg(palette.header)]],
  });
  const inner = { x: area.x + 1, y: area.y + 1, w: area.w - 2, h: area.h - 2 };
  if (inner.w <= 0 || inner.h <= 0) return;
  const kinds = { A: palette.success, D: palette.danger, M: palette.warning };
  const right = inner.x + inner.w;
  const first = scrollWindow(current, files.length, inner.h);

  for (let at = first; at < Math.min(files.length, first + inner.h); at += 1) {
    const file = files[at];
    const y = inner.y + at - first;
    const stats = file.added + file.removed > 0 ? ` +${file.added} -${file.removed}` : "";
    const room = Math.max(0, inner.w - 2 - stats.length);
    const path = textWidth(file.path) <= room ? file.path : `...${takeWidthEnd(file.path, Math.max(0, room - 3))}`;
    const slash = path.lastIndexOf("/") + 1;
    const selected = at === current;

    let x = canvas.text(inner.x, y, `${file.kind} `, fg(kinds[file.kind]), right);
    x = canvas.text(x, y, path.slice(0, slash), fg(palette.dimmed), right);
    canvas.text(x, y, path.slice(slash), selected ? fg(palette.text, { bold: true }) : fg(palette.text), right);
    if (stats && inner.w > stats.length + 4) {
      const end = canvas.text(right - stats.length, y, ` +${file.added}`, fg(palette.success), right);
      canvas.text(end, y, ` -${file.removed}`, fg(palette.danger), right);
    }
    if (selected) canvas.restyle({ x: inner.x, y, w: inner.w, h: 1 }, { bg: palette.highlightRowBg });
    hits.push({ x: inner.x, y, w: inner.w, h: 1, action: "file", value: file.line });
  }
}

/**
 * @param {Frame} frame
 * @param {Diff} diff
 * @param {boolean} dirty the diff has changes that could be staged
 * @returns {Hint[]}
 */
function diffHints({ palette }, diff, dirty) {
  if (diff.mode === "patch") {
    return [
      { key: "y", label: "Stage" },
      { key: "n", label: "Skip" },
      ...(diff.canUndo === false ? [] : [{ key: "u", label: "Undo" }]),
      { key: "s", label: "Split" },
      { key: "o", label: "Comment" },
      { key: "j/k", label: "Nav", press: null },
      { key: "q", label: "Quit" },
    ];
  }
  const on = fg(palette.success, { bold: true });
  const off = fg(palette.dimmed);
  const wip = diff.mode === "wip";
  return [
    { key: "Tab", detail: [["WIP", wip ? on : off], [" | ", fg(palette.border)], ["Review", wip ? off : on]] },
    ...(wip && dirty ? [{ key: "a", label: "Patch" }] : []),
    { key: "j/k", label: "Scroll", press: null },
    { key: "c", label: "Commit" },
    { key: "m", label: "Merge" },
    { key: "q", label: "Close" },
  ];
}

/**
 * Draw the diff view over the whole screen.
 *
 * @param {Frame} frame
 * @param {Rect} area
 * @returns {number} diff lines visible at once
 */
export function drawDiff(frame, area) {
  const { state, canvas, palette, hits } = frame;
  const diff = /** @type {Diff} */ (state.diff);
  const lines = Array.isArray(diff.lines) ? diff.lines.map((line) => String(line ?? "")) : [];
  const raw = lines.map(stripAnsi);
  const patch = diff.mode === "patch";
  const content = { ...area, h: Math.max(0, area.h - 1) };
  const footer = { x: area.x, y: area.y + content.h, w: area.w, h: Math.min(1, area.h) };

  const files = patch ? [] : fileEntries(diff, raw);
  let sidebarWidth = files.length > 0 ? Math.min(Math.floor(area.w / 4), area.w - MIN_DIFF_WIDTH) : 0;
  if (sidebarWidth < MIN_SIDEBAR_WIDTH) sidebarWidth = 0;
  const main = { ...content, w: content.w - sidebarWidth };
  const visible = Math.max(0, main.h - 2);
  const scroll = Math.max(0, Math.min(Math.floor(Number(diff.scroll) || 0), Math.max(0, lines.length - visible)));

  const counted = countChanges(raw);
  const added = Number.isFinite(diff.added) ? Number(diff.added) : counted.added;
  const removed = Number.isFinite(diff.deleted) ? Number(diff.deleted) : counted.removed;

  /** @type {Span[]} */
  let title;
  if (patch) {
    const hunk = counted.added + counted.removed > 0 ? counted : { added, removed };
    const file = clean(diff.file || diff.files?.[0]?.path) || hunkFile(raw);
    const position = diff.hunkCount && diff.hunkCount > 0 ? `[${(diff.hunkIndex ?? 0) + 1}/${diff.hunkCount}] ` : "";
    title = [
      [" PATCH ", { fg: palette.currentRowBg, bg: palette.accent, bold: true }],
      [file ? ` ${file} ` : " ", fg(palette.header, { bold: true })],
      [position, fg(palette.keycap)],
      ...statSpans(frame, hunk.added, hunk.removed),
    ];
  } else {
    title = [[` ${diffTitle(frame, diff)} `, fg(palette.header, { bold: true })], ...statSpans(frame, added, removed)];
  }
  canvas.box(main, { style: fg(patch ? palette.accent : palette.border), title });

  const limit = main.x + main.w - 1;
  if (lines.length === 0) {
    const note = diff.loading ? `${frame.spinner} Loading diff...` : EMPTY[diff.mode] ?? EMPTY.wip;
    if (visible > 0) canvas.text(main.x + 1, main.y + 1, note, fg(palette.dimmed), limit);
  }
  for (let row = 0; row < Math.min(visible, lines.length - scroll); row += 1) {
    canvas.spans(main.x + 1, main.y + 1 + row, diffLine(frame, lines[scroll + row]), limit);
  }
  hits.push({ ...main, action: "preview" });

  if (sidebarWidth > 0) {
    const current = files.reduce((found, file, at) => (file.line <= scroll ? at : found), 0);
    drawFiles(frame, { x: main.x + main.w, y: content.y, w: sidebarWidth, h: content.h }, files, current);
  }

  if (footer.h > 0) {
    if (patch && typeof diff.comment === "string") drawCommentPrompt(frame, footer, diff.comment);
    else if (clean(state.message) !== "") drawStatus(frame, footer, state.message);
    else drawHints(frame, footer, diffHints(frame, diff, added + removed > 0));
  }
  return visible;
}
