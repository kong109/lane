import { describe, expect, test } from "bun:test";
import { render } from "../scripts/lib/dashboard/render.mjs";

/**
 * @typedef {import("../scripts/lib/dashboard/render-format.mjs").State} State
 * @typedef {import("../scripts/lib/dashboard/render-format.mjs").Row} Row
 * @typedef {import("../scripts/lib/dashboard/render-format.mjs").Hit} Hit
 */

const SGR = /\x1b\[[0-9;]*m/g;
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uff01-\uff60]|\p{Emoji_Presentation}/u;
const ZERO = /\p{M}|\u200d/u;

/**
 * Terminal columns of plain text, measured apart from the renderer.
 *
 * @param {string} text
 */
function columns(text) {
  let total = 0;
  for (const char of text) total += WIDE.test(char) ? 2 : ZERO.test(char) ? 0 : 1;
  return total;
}

/**
 * @param {Partial<State>} [overrides]
 * @returns {State}
 */
function state(overrides = {}) {
  return {
    config: {},
    tab: "agents",
    sort: "priority",
    worktreeSort: "natural",
    sessionOnly: false,
    hideStale: false,
    previewSize: 60,
    theme: "default",
    project: null,
    filter: "",
    mode: "normal",
    rows: [],
    index: 0,
    previewScroll: 0,
    preview: "",
    message: "",
    loading: false,
    dialog: null,
    diff: null,
    spinner: 0,
    ...overrides,
  };
}

/**
 * @param {Partial<Row>} [overrides]
 * @returns {Row}
 */
function agent(overrides = {}) {
  return {
    host: "local",
    project: "lane",
    handle: "fix-auth",
    path: "/work/lane__worktrees/fix-auth",
    branch: "fix-auth",
    merged: "unmerged",
    clean: false,
    age_secs: 7200,
    window: true,
    status: "working",
    record: "lane",
    stale: false,
    main: false,
    kept: false,
    id: "local:fix-auth",
    title: "Fix the login flow",
    elapsed: 75,
    current: false,
    order: 1,
    base: "main",
    git: { added: 3, deleted: 1, branchAdded: 120, branchDeleted: 14, gone: false },
    pr: null,
    ...overrides,
  };
}

/** The single main checkout the reference captures were taken with. */
const FIXTURE_WORKTREE = agent({
  project: "fixture",
  handle: "fixture",
  path: "/work/fixture",
  branch: "main",
  merged: null,
  clean: true,
  age_secs: 14,
  window: false,
  status: "-",
  main: true,
  id: "local:fixture",
  title: "",
  elapsed: null,
  git: { added: 0, deleted: 0, branchAdded: 0, branchDeleted: 0, gone: false },
});

const FIXTURE_LOG = "7f0a81a\t14 seconds ago\tinit";

const AGENTS = [
  agent({ kind: "claude" }),
  agent({
    id: "local:i18n",
    kind: "codex",
    handle: "日本語-branch",
    path: "/work/lane__worktrees/i18n",
    branch: "日本語-branch",
    clean: true,
    status: "waiting",
    elapsed: 1900,
    title: "翻訳を更新する 🎉 done",
    git: { added: 0, deleted: 0, branchAdded: 8, branchDeleted: 2, gone: false },
    pr: { number: 42, title: "Translate the docs", url: "https://example.test/42", state: "OPEN", checks: "pass", issues: "" },
  }),
  agent({
    id: "devbox:api",
    kind: "pi",
    host: "devbox",
    handle: "api",
    path: "/srv/lane__worktrees/api",
    branch: "api",
    status: "done",
    stale: true,
    current: true,
    elapsed: 9000,
    title: "Ship the API",
    git: null,
    pr: { number: 7, title: "API", url: "https://example.test/7", state: "MERGED", checks: "fail", issues: "" },
  }),
  agent({
    id: "local:main",
    handle: null,
    path: "/work/lane",
    branch: "main",
    main: true,
    clean: true,
    status: "stalled",
    elapsed: null,
    title: "",
    git: { added: 0, deleted: 0, branchAdded: 0, branchDeleted: 0, gone: true },
  }),
];

const PREVIEW = Array.from({ length: 30 }, (_, at) => `output line ${at + 1}`).join("\n");

const DIFF_LINES = [
  "diff --git a/src/a.js b/src/a.js",
  "index 111..222 100644",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  "diff --git a/docs/guide/dashboard/readme.md b/docs/guide/dashboard/readme.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/docs/guide/dashboard/readme.md",
  "@@ -0,0 +1,2 @@",
  "+# Title",
  "+text",
];

const DIFF_FILES = [
  { path: "src/a.js", line: 0 },
  { path: "docs/guide/dashboard/readme.md", line: 9 },
];

const HELP_ROWS = [
  ["?", "Show help"],
  ["q", "Quit"],
  ["j/k", "Navigate up/down"],
  ["Enter", "Jump to agent"],
  ["Tab", "Switch view"],
  ["Bksp", "Last agent"],
  ["p", "Peek agent (keep popup)"],
  ["s", "Choose sort order"],
  ["F", "Toggle session filter"],
  ["f", "Toggle stale filter"],
  ["i", "Enter input mode"],
  ["Ctrl+u/d", "Scroll preview"],
  ["+/-", "Resize preview"],
  ["d", "View diff"],
  ["c", "Commit changes"],
  ["m", "Merge branch"],
  ["b", "Change base branch"],
  ["o", "Open PR in browser"],
  ["O", "Open PR checks in browser"],
  ["X", "Kill agent"],
  ["r", "Remove worktree"],
  ["R", "Sweep cleanup"],
  ["/", "Filter agents"],
  ["T", "Cycle theme"],
  [":", "Command palette"],
  ["1-9", "Quick jump"],
];

const HELP = {
  kind: "help",
  title: "Dashboard",
  lines: HELP_ROWS.map(([key, label]) => `${key.padStart(8)}  · ${label}`),
  items: [],
  index: 0,
  footer: "any key to close",
};

const PALETTE = {
  kind: "palette",
  title: "Command Palette",
  lines: [],
  items: [
    "Show help              ?",
    "Quit                   q",
    "Switch to worktrees  Tab",
    "Jump to agent      Enter",
    "Last agent          Bksp",
    "Peek agent             p",
    "View diff              d",
    "Commit changes         c",
    "Merge branch           m",
  ],
  index: 0,
  query: "",
  footer: "Enter run  Esc cancel",
};

const ADD = {
  kind: "add",
  title: "Add Worktree",
  lines: ["Base: feature-dashboard", "Worktree for existing branch 'feature-auth'"],
  items: ["feature-auth", "feature-dashboard", "fix/login-bug", "fix/logout-bug", "release/0.2.0", "testb", "zeta"],
  index: 0,
  query: "",
  footer: "Enter select  ^b base  ^p PRs  Esc cancel",
};

/**
 * The screen as plain text: colors removed, trailing spaces trimmed.
 *
 * @param {Partial<State>} overrides
 * @param {number} width
 * @param {number} height
 */
function screen(overrides, width, height) {
  return render(state(overrides), width, height)
    .lines.map((line) => line.replace(SGR, "").trimEnd())
    .join("\n");
}

/**
 * @param {Hit[]} hits
 * @param {number} x
 * @param {number} y
 * @returns {Hit | undefined} the topmost hit under a point
 */
function hitAt(hits, x, y) {
  return hits.findLast((hit) => x >= hit.x && x < hit.x + hit.w && y >= hit.y && y < hit.y + hit.h);
}

/**
 * Where a piece of text starts on the plain screen.
 *
 * @param {string[]} lines
 * @param {string} text
 * @returns {{ x: number, y: number }}
 */
function locate(lines, text) {
  const y = lines.findIndex((line) => line.replace(SGR, "").includes(text));
  if (y === -1) throw new Error(`"${text}" is not on screen`);
  const plain = lines[y].replace(SGR, "");
  return { x: columns(plain.slice(0, plain.indexOf(text))), y };
}

describe("reference captures at 124 by 34", () => {
  test("empty agents tab", () => {
    expect(screen({}, 124, 34)).toBe(REFERENCE_AGENTS);
  });

  test("worktrees tab with one main checkout", () => {
    expect(screen({ tab: "worktrees", rows: [FIXTURE_WORKTREE], preview: FIXTURE_LOG }, 124, 34)).toBe(REFERENCE_WORKTREES);
  });

  test("help over the agents tab", () => {
    expect(screen({ dialog: HELP }, 124, 34)).toBe(REFERENCE_HELP);
  });

  test("command palette over the agents tab", () => {
    expect(screen({ dialog: PALETTE }, 124, 34)).toBe(REFERENCE_PALETTE);
  });

  test("add dialog over the worktrees tab", () => {
    expect(screen({ tab: "worktrees", rows: [FIXTURE_WORKTREE], preview: FIXTURE_LOG, dialog: ADD }, 124, 34)).toBe(REFERENCE_ADD);
  });
});

describe("dashboard views", () => {
  test("agents with status, git, pull request, elapsed time and title", () => {
    expect(screen({ rows: AGENTS, index: 1, preview: PREVIEW }, 110, 18)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the login flow
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更新する 🎉 d…
        3    π   lane    api            devbox   -                 #7 ◆ ×   ✅ 💤    02:30:00   Ship the API
        4    ◇   lane    main           local    gone              -        ⏳       -

      ┌ Preview: 日本語-branch ────────────────────────────────────────────────────────────────────────────────────┐
      │output line 24                                                                                              │
      │output line 25                                                                                              │
      │output line 26                                                                                              │
      │output line 27                                                                                              │
      │output line 28                                                                                              │
      │output line 29                                                                                              │
      │output line 30                                                                                              │
      └────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit               ? Help"
    `);
  });

  test("worktrees with details and git log", () => {
    const log = "abc1234\t2 hours ago\tfeat: add the thing\ndef5678\t3 days ago\tfix: the other thing";
    expect(screen({ tab: "worktrees", rows: AGENTS, index: 1, preview: log }, 110, 20)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   f Both   C Columns
      ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Project Worktree       Machine  Git               PR       Mux  Age  Agent
        1  lane    fix-auth       local    +120 -14 * +3 -1  -        ●    2h   🤖 ⠋
      ▌ 2  lane    日本語-branch  local    +8 -2             #42 ● ✓  ●    2h   💬
        3  lane    api            devbox   -                 #7 ◆ ×   ●    2h   ✅
        4  lane    main           local    gone              -        ●    2h   ⏳


      ┌ 日本語-branch ───────────────────────┐┌ Git Log ───────────────────────────────────────────────────────────┐
      │Branch  日本語-branch                 ││abc1234  2 hours ago  feat: add the thing                           │
      │Base    main                          ││def5678  3 days ago  fix: the other thing                           │
      │Diff    +8 -2 committed               ││                                                                    │
      │Merged  no                            ││                                                                    │
      │PR      #42 ● ✓                       ││                                                                    │
      │        Translate the docs            ││                                                                    │
      │Agent   💬                            ││                                                                    │
      │Mux     ● active                      ││                                                                    │
      └──────────────────────────────────────┘└────────────────────────────────────────────────────────────────────┘
        Enter Open │ a Add │ r Remove │ R Sweep │ c Close window │ o PR │ s Sort (natural) │ q Quit          ? Help"
    `);
  });

  test("side by side puts the preview on the left", () => {
    expect(screen({ rows: AGENTS, preview: PREVIEW, config: { layout: "side_by_side" } }, 130, 12)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
      ┌ Preview: fix-auth ─────────────────────────────────────────────────────────┐  #  Agent Worktree       Status   Time       Title
      │output line 24                                                              │▌ 1    ✳   fix-auth       🤖 ⠋     00:01:15   Fix t…
      │output line 25                                                              │  2    ⬡   日本語-branch  💬       00:31:40   翻訳…
      │output line 26                                                              │  3    π   api            ✅ 💤    02:30:00   Ship …
      │output line 27                                                              │  4    ◇   main           ⏳       -
      │output line 28                                                              │
      │output line 29                                                              │
      │output line 30                                                              │
      └────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ 1-9 Jump │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ Tab Worktrees │ q Quit        ? Help"
    `);
  });

  test("a narrow terminal drops columns and hints whole", () => {
    expect(screen({ rows: AGENTS, preview: PREVIEW }, 50, 14)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ──────────────────────────────────────────────────
        #  Agent Worktree     Status   Time       Title
      ▌ 1    ✳   fix-auth     🤖 ⠋     00:01:15   Fix t…
        2    ⬡   日本語-bran… 💬       00:31:40   翻訳…
        3    π   api          ✅ 💤    02:30:00   Ship …
      ┌ Preview: fix-auth ─────────────────────────────┐
      │output line 26                                  │
      │output line 27                                  │
      │output line 28                                  │
      │output line 29                                  │
      │output line 30                                  │
      └────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ q Quit         ? Help"
    `);
  });

  test("the worktree filter is visible and clickable even with no matching rows", () => {
    const { lines, hits } = render(state({ tab: "worktrees", worktreeView: "linked" }), 48, 16);
    expect(lines[0].replace(SGR, "")).toContain("f Linked only");
    expect(hits).toContainEqual(expect.objectContaining({ action: "key", value: "f", y: 0 }));
  });

  test("empty worktrees tab", () => {
    expect(screen({ tab: "worktrees" }, 70, 10)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   f Both   C Columns
      ──────────────────────────────────────────────────────────────────────



      ┌ Info ───────────────────────┐┌ Git Log ────────────────────────────┐
      │(no worktree selected)       ││                                     │
      │                             ││                                     │
      └─────────────────────────────┘└─────────────────────────────────────┘
        Enter Open │ a Add │ r Remove │ R Sweep │ q Quit             ? Help"
    `);
  });

  test("filter prompt, input prompt and status message replace the hints", () => {
    const footer = (/** @type {Partial<State>} */ overrides) => screen({ rows: AGENTS, ...overrides }, 80, 12).split("\n").at(-1);
    expect(footer({ mode: "filter", filter: "api" })).toBe("  /api_  Enter accept  Esc clear");
    expect(footer({ mode: "input", config: { input_exit_key: "Ctrl+q" } })).toBe(
      "  INPUT MODE  type to send keys to agent  Ctrl+q exit",
    );
    expect(footer({ message: "Killed agent 'fix-auth'" })).toBe("  Killed agent 'fix-auth'");
    expect(footer({ message: `Removed ${"a very long worktree name ".repeat(4)}` })).toBe(
      "  Removed a very long worktree name a very long worktree name a very long…",
    );
    expect(screen({ rows: AGENTS, filter: "api" }, 124, 12).split("\n").at(-1)).toContain("f Stale (shown) │ / Filter (api) │ q Quit");
  });

  test("input mode retitles the preview", () => {
    expect(screen({ rows: AGENTS, mode: "input", preview: PREVIEW }, 60, 12).split("\n")[6]).toStartWith("┌ INPUT: fix-auth ─");
  });

  test("the preview shows the tail and scrolls back", () => {
    const body = (/** @type {number} */ previewScroll) =>
      screen({ rows: AGENTS, preview: PREVIEW, previewScroll }, 60, 14).split("\n").slice(7, 12);
    expect(body(0)).toEqual([26, 27, 28, 29, 30].map((at) => `│output line ${at}`.padEnd(59) + "│"));
    expect(body(5)[0]).toStartWith("│output line 21");
    expect(body(999)[0]).toStartWith("│output line 1 ");
    expect(render(state({ rows: AGENTS, preview: PREVIEW }), 60, 14).pageSize).toBe(3);
  });

  test("input never labels a replacement agent as the live target", () => {
    const text = screen({ rows: AGENTS, mode: "input", inputId: "missing", preview: "other agent output" }, 80, 14);
    expect(text).toContain("INPUT PAUSED");
    expect(text).toContain("Esc exit");
    expect(text).not.toContain("other agent output");
  });

  test("preview placeholders", () => {
    const first = (/** @type {Partial<State>} */ overrides) => screen(overrides, 40, 12).split("\n")[7];
    expect(first({})).toStartWith("│(no agent selected)");
    expect(first({ rows: AGENTS, preview: null })).toStartWith("│(pane not available)");
    expect(first({ rows: AGENTS, preview: " \n" })).toStartWith("│(empty output)");
  });

  test("the table scrolls to keep the selection visible", () => {
    const rows = Array.from({ length: 30 }, (_, at) => agent({ id: `a${at}`, handle: `lane-${at}`, path: `/w/${at}` }));
    const view = state({ rows, index: 20 });
    const lines = screen(view, 80, 14).split("\n");
    expect(lines[5]).toStartWith("▌      ◇   lane    lane-20");
    expect(lines[6]).toStartWith("┌ Preview: lane-20 ─");
    const { hits } = render(view, 80, 14);
    expect(hitAt(hits, 10, 5)).toMatchObject({ action: "row", value: 20 });
    expect(hitAt(hits, 10, 3)).toMatchObject({ action: "row", value: 18 });
  });
});

describe("diff views", () => {
  const wip = { mode: "wip", lines: DIFF_LINES, files: DIFF_FILES, scroll: 0, added: 4, deleted: 1 };
  const patch = { mode: "patch", lines: DIFF_LINES.slice(0, 9), files: [], scroll: 0, added: 2, deleted: 1, hunkIndex: 1, hunkCount: 3 };

  test("diff with file sidebar", () => {
    expect(screen({ rows: AGENTS, diff: wip }, 100, 14)).toMatchInlineSnapshot(`
      "┌ WIP: fix-auth +4 -1 ────────────────────────────────────────────────────┐┌ Files (2) ────────────┐
      │diff --git a/src/a.js b/src/a.js                                         ││M src/a.js        +2 -1│
      │index 111..222 100644                                                    ││A ...rd/readme.md +2 -0│
      │--- a/src/a.js                                                           ││                       │
      │+++ b/src/a.js                                                           ││                       │
      │@@ -1,3 +1,4 @@                                                          ││                       │
      │ const a = 1;                                                            ││                       │
      │-const b = 2;                                                            ││                       │
      │+const b = 3;                                                            ││                       │
      │+const c = 4;                                                            ││                       │
      │diff --git a/docs/guide/dashboard/readme.md b/docs/guide/dashboard/readme││                       │
      │new file mode 100644                                                     ││                       │
      └─────────────────────────────────────────────────────────────────────────┘└───────────────────────┘
        Tab WIP | Review │ a Patch │ j/k Scroll │ c Commit │ m Merge │ q Close                     ? Help"
    `);
  });

  test("the open diff names its worktree and resolved base after selection moves", () => {
    const row = agent({ host: "box", handle: "topic", base: "main" });
    const diff = { ...wip, row, mode: "review", base: "origin/develop" };
    expect(screen({ rows: AGENTS, diff }, 100, 14)).toStartWith("┌ Review: box/topic → origin/develop ");
    expect(screen({ rows: [], diff: { ...wip, row } }, 100, 14)).toStartWith("┌ WIP: box/topic ");
  });

  test("review names the base and marks its tab", () => {
    const lines = screen({ rows: AGENTS, diff: { ...wip, mode: "review" } }, 100, 14).split("\n");
    expect(lines[0]).toStartWith("┌ Review: fix-auth → main +4 -1 ─");
    expect(lines.at(-1)).toStartWith("  Tab WIP | Review │ j/k Scroll │ c Commit");
  });

  test("patch mode shows the file with formatted output and no counter when empty", () => {
    const diff = { ...patch, files: [{ path: "src/formatted.js", line: 0 }], lines: ["formatted"] };
    expect(screen({ diff }, 100, 12)).toStartWith("┌ PATCH  src/formatted.js [2/3]");
    const empty = { ...patch, hunkCount: 0, hunkIndex: 0, lines: ["No unstaged changes"], added: 0, deleted: 0 };
    const text = screen({ diff: empty }, 100, 12);
    expect(text).toContain("No unstaged changes");
    expect(text.split("\n")[0]).not.toContain("[1/0]");
  });

  test("patch mode shows one hunk and its position", () => {
    expect(screen({ rows: AGENTS, diff: patch }, 100, 12)).toMatchInlineSnapshot(`
      "┌ PATCH  src/a.js [2/3] +2 -1 ─────────────────────────────────────────────────────────────────────┐
      │diff --git a/src/a.js b/src/a.js                                                                  │
      │index 111..222 100644                                                                             │
      │--- a/src/a.js                                                                                    │
      │+++ b/src/a.js                                                                                    │
      │@@ -1,3 +1,4 @@                                                                                   │
      │ const a = 1;                                                                                     │
      │-const b = 2;                                                                                     │
      │+const b = 3;                                                                                     │
      │+const c = 4;                                                                                     │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        y Stage │ n Skip │ u Undo │ s Split │ o Comment │ j/k Nav │ q Quit                         ? Help"
    `);
  });

  test("writing a comment replaces the patch hints", () => {
    const footer = (/** @type {string} */ comment) => screen({ rows: AGENTS, diff: { ...patch, comment } }, 100, 12).split("\n").at(-1);
    expect(footer("why this?")).toBe("  Enter Send │ Esc Cancel  │ why this?|");
    expect(footer("")).toBe("  Enter Send │ Esc Cancel  │ |Type your comment...");
  });

  test("empty and loading diffs say so", () => {
    const first = (/** @type {object} */ diff) => screen({ rows: AGENTS, diff: { lines: [], files: [], scroll: 0, ...diff } }, 60, 8).split("\n")[1];
    expect(first({ mode: "wip" })).toStartWith("│No uncommitted changes");
    expect(first({ mode: "review" })).toStartWith("│No commits on this branch yet");
    expect(first({ mode: "wip", loading: true })).toStartWith("│⠋ Loading diff...");
  });

  test("the page size is the number of visible diff lines", () => {
    expect(render(state({ rows: AGENTS, diff: wip }), 100, 14).pageSize).toBe(11);
  });

  test("scrolling moves the diff and the current file", () => {
    const view = state({ rows: AGENTS, diff: { ...wip, scroll: 9 } });
    const { lines } = render(view, 100, 10);
    expect(lines[1].replace(SGR, "")).toStartWith("│diff --git a/docs/guide/dashboard/readme.md");
    expect(lines[2]).toContain("\x1b[0;1;38;2;205;214;244;48;2;40;48;62mreadme.md");
  });

  test("lines that carry colors keep them and lose every other escape", () => {
    const lines = ["\x1b[32m+added\x1b[0m \x1b[2Kplain", "\x1b[38;5;203m-gone\x1b[0m", "\x1b[38;2;1;2;3mtrue\x1b[m"];
    const out = render(state({ diff: { mode: "wip", lines, files: [], scroll: 0, added: 1, deleted: 1 } }), 40, 6).lines;
    expect(out[1]).toStartWith("\x1b[0;38;2;58;74;94m│\x1b[0;32m+added\x1b[0m plain");
    expect(out[2]).toContain("\x1b[0;38;5;203m-gone\x1b[0m");
    expect(out[3]).toContain("\x1b[0;38;2;1;2;3mtrue\x1b[0m");
  });
});

describe("dialogs", () => {
  const over = (/** @type {object} */ dialog) => screen({ rows: AGENTS, index: 1, preview: PREVIEW, dialog }, 100, 20);

  test("distinguishes clones on the same host and keeps the checkout name visible in long paths", () => {
    const clone = { ...FIXTURE_WORKTREE, handle: null, host: "box", path: "/a/long/path/to/the/second/clone/fixture-vm" };
    const rows = [{ ...FIXTURE_WORKTREE, host: "box" }, clone];
    const shown = screen({ tab: "worktrees", rows, index: 1 }, 124, 34);
    expect(shown.split("\n")[4]).toContain("fixture-vm");
    expect(shown).toContain("primary checkout");
    expect(shown).toMatch(/Path +….*\/fixture-vm/);
  });

  test("picked columns follow the requested order even without a PR or remote", () => {
    const panel = screen({ rows: [agent()], agentColumns: ["pr", "title", "machine"] }, 100, 16);
    expect(panel.split("\n")[2].trim().split(/\s+/)).toEqual(["PR", "Title", "Machine"]);
    expect(panel).toContain("local");
    expect(panel).not.toContain("fix-auth  local");
  });

  test("a narrow table favors the first columns the user picked", () => {
    const view = { rows: [agent()], agentColumns: ["machine", "status", "time", "title"] };
    const header = screen(view, 22, 14).split("\n")[2];
    expect(header.trim().split(/\s+/)).toEqual(["Machine", "Status"]);
  });

  test("a long warning wraps to reveal its reason on narrow screens", () => {
    const message = "buildhost: Cannot list worktrees in C:\\Users\\dev\\projects\\app (Git ownership check failed)";
    const dialog = { kind: "warnings", title: "Scan warning 1 of 3", lines: [message], items: [], index: 0, footer: "Esc close" };
    const shown = screen({ dialog }, 48, 12);
    expect(shown).toContain("buildhost");
    expect(shown).toContain("ownership check");
    expect(shown).toContain("Esc close");
  });

  test("row menu opens under the selected row", () => {
    const menu = { kind: "menu", title: "Agent actions", lines: [], items: ["Jump to agent  Enter", "Peek agent         p", "View diff          d"], index: 1, footer: "" };
    expect(over(menu)).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the l…
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更…
        3 ╭ Agent actions ─────────╮    devbox   -                 #7 ◆ ×   ✅ 💤    02:30:00   Ship the …
        4 │  Jump to agent   Enter │    local    gone              -        ⏳       -
          │> Peek agent          p │
          │  View diff           d │
      ┌ Pr╰────────────────────────╯─────────────────────────────────────────────────────────────────────┐
      │output line 23                                                                                    │
      │output line 24                                                                                    │
      │output line 25                                                                                    │
      │output line 26                                                                                    │
      │output line 27                                                                                    │
      │output line 28                                                                                    │
      │output line 29                                                                                    │
      │output line 30                                                                                    │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit     ? Help"
    `);
  });

  test("row menu opens at the pointer when one is given", () => {
    const menu = { kind: "menu", title: "Agent actions", lines: [], items: ["Jump to agent  Enter"], index: 0, footer: "", x: 70, y: 18 };
    const lines = over(menu).split("\n");
    expect(lines[17].slice(70)).toStartWith("╭ Agent actions ─────────╮");
    expect(lines[19].slice(70)).toStartWith("╰────────────────────────╯");
  });

  test("kill confirmation", () => {
    expect(over({ kind: "kill", title: "Kill Agent", lines: ["Kill working agent 'fix-auth'?"], items: [], index: 0, footer: "y kill  n cancel" })).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the l…
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更…
        3    π   lane    api            devbox   -                 #7 ◆ ×   ✅ 💤    02:30:00   Ship the …
        4    ◇   lane    main           local    gone              -        ⏳       -

                                       ╭ Kill Agent ────────────────────╮
      ┌ Preview: 日本語-branch ────────│ Kill working agent 'fix-auth'? │────────────────────────────────┐
      │output line 23                  │ y kill  n cancel               │                                │
      │output line 24                  ╰────────────────────────────────╯                                │
      │output line 25                                                                                    │
      │output line 26                                                                                    │
      │output line 27                                                                                    │
      │output line 28                                                                                    │
      │output line 29                                                                                    │
      │output line 30                                                                                    │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit     ? Help"
    `);
  });

  test("narrow removal confirmations keep the host, checkout name and branch decision visible", () => {
    const lines = ["Remove topic?", "box · /work/team/long-path/to/project__worktrees/topic", "Branch will be kept."];
    const dialog = { kind: "remove", title: "Remove Worktree", lines, items: [], index: 0, footer: "y remove  n cancel" };
    const shown = screen({ dialog }, 40, 10);
    expect(shown).toContain("box · ");
    expect(shown).toContain("/topic");
    expect(shown).toContain("Branch will be kept.");
  });

  test("remove confirmation with warnings", () => {
    const lines = ["Remove fix-auth?", "", "Has uncommitted changes.", "Has unmerged commits.", "Branch will be deleted."];
    expect(over({ kind: "remove", title: "Remove Worktree", lines, items: [], index: 0, footer: "f force  n cancel  k keep branch" })).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the l…
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更…
        3    π   lane    api      ╭ Remove Worktree ─────────────────────────╮ 💤    02:30:00   Ship the …
        4    ◇   lane    main     │ Remove fix-auth?                         │       -
                                  │                                          │
                                  │ Has uncommitted changes.                 │
      ┌ Preview: 日本語-branch ───│ Has unmerged commits.                    │───────────────────────────┐
      │output line 23             │ Branch will be deleted.                  │                           │
      │output line 24             │                                          │                           │
      │output line 25             │ f force  n cancel  k keep branch         │                           │
      │output line 26             ╰──────────────────────────────────────────╯                           │
      │output line 27                                                                                    │
      │output line 28                                                                                    │
      │output line 29                                                                                    │
      │output line 30                                                                                    │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit     ? Help"
    `);
  });

  test("sweep checklist", () => {
    const items = ["[x] old-one (merged)", "[ ] other (gone, dirty)"];
    expect(over({ kind: "sweep", title: "Sweep", lines: [], items, index: 1, footer: "Space toggle  Enter remove (1)  Esc cancel" })).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the l…
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更…
        3    π   lane    api            devbox   -                 #7 ◆ ×   ✅ 💤    02:30:00   Ship the …
        4    ◇   lane    main           local    gone              -        ⏳       -
                                ╭ Sweep ───────────────────────────────────────╮
                                │  [x] old-one (merged)                        │
      ┌ Preview: 日本語-branch ─│> [ ] other (gone, dirty)                     │─────────────────────────┐
      │output line 23           │                                              │                         │
      │output line 24           │ Space toggle  Enter remove (1)  Esc cancel   │                         │
      │output line 25           ╰──────────────────────────────────────────────╯                         │
      │output line 26                                                                                    │
      │output line 27                                                                                    │
      │output line 28                                                                                    │
      │output line 29                                                                                    │
      │output line 30                                                                                    │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit     ? Help"
    `);
  });

  test("base picker with a query", () => {
    const items = ["main (current)", "develop", "release/1"];
    expect(over({ kind: "base", title: "Set Base Branch", lines: [], items, index: 1, query: "e", footer: "Enter set base  Esc cancel" })).toMatchInlineSnapshot(`
      "  Agents │ Worktrees   C Columns
      ────────────────────────────────────────────────────────────────────────────────────────────────────
        #  Agent Project Worktree       Machine  Git               PR       Status   Time       Title
        1    ✳   lane    fix-auth       local    +120 -14 * +3 -1  -        🤖 ⠋     00:01:15   Fix the l…
      ▌ 2    ⬡   lane    日本語-branch  local    +8 -2             #42 ● ✓  💬       00:31:40   翻訳を更…
        3    π   lane    api   ╭ Set Base Branch ───────────────────────────────╮    02:30:00   Ship the …
        4    ◇   lane    main  │ /e_                                            │    -
                               │                                                │
                               │  main (current)                                │
      ┌ Preview: 日本語-branch │> develop                                       │────────────────────────┐
      │output line 23          │  release/1                                     │                        │
      │output line 24          │                                                │                        │
      │output line 25          │                                                │                        │
      │output line 26          │ Enter set base  Esc cancel                     │                        │
      │output line 27          ╰────────────────────────────────────────────────╯                        │
      │output line 28                                                                                    │
      │output line 29                                                                                    │
      │output line 30                                                                                    │
      └──────────────────────────────────────────────────────────────────────────────────────────────────┘
        i Input │ d Diff │ o PR │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ q Quit     ? Help"
    `);
  });

  test("a long list scrolls around the selection", () => {
    const items = Array.from({ length: 40 }, (_, at) => `project-${at}`);
    const view = state({ dialog: { kind: "project", title: "Switch Project", lines: [], items, index: 25, query: "", footer: "Enter switch  Esc cancel" } });
    const lines = screen(view, 100, 30).split("\n");
    const shown = lines.filter((line) => line.includes("project-"));
    expect(shown).toHaveLength(6);
    expect(shown[0]).toContain("  project-22");
    expect(shown[3]).toContain("> project-25");
    const { x, y } = locate(lines, "> project-25");
    expect(hitAt(render(view, 100, 30).hits, x, y)).toMatchObject({ action: "item", value: 25 });
  });

  test("the screen behind a dialog recedes and stops taking clicks", () => {
    const { lines, hits } = render(state({ rows: AGENTS, dialog: HELP }), 124, 40);
    expect(lines[0]).toContain("\x1b[0;1;2;38;2;180;200;220mAgents");
    expect(hits.every((hit) => hit.action === "key" || hit.action === "item")).toBe(true);
    expect(hits).toEqual([{ x: 42, y: 34, w: 16, h: 1, action: "key", value: "Esc" }]);
  });
});

describe("click regions", () => {
  test("tabs, rows, preview and footer keys", () => {
    const agentArt = new Map([["claude", "AAAA"]]);
    const { hits } = render(state({ rows: AGENTS, index: 1, preview: PREVIEW, agentArt }), 124, 20);
    expect(hitAt(hits, 2, 0)).toEqual({ x: 2, y: 0, w: 6, h: 1, action: "tab", value: "agents" });
    expect(hitAt(hits, 11, 0)).toEqual({ x: 11, y: 0, w: 9, h: 1, action: "tab", value: "worktrees" });
    expect(hitAt(hits, 9, 0)).toBeUndefined();
    expect(hitAt(hits, 40, 3)).toEqual({ x: 0, y: 3, w: 124, h: 1, action: "row", value: 0, iconX: 6 });
    expect(hitAt(hits, 40, 4)).not.toHaveProperty("iconX");
    expect(hitAt(hits, 0, 6)).toMatchObject({ action: "row", value: 3 });
    expect(hitAt(hits, 0, 2)).toBeUndefined();
    expect(hitAt(hits, 60, 12)).toMatchObject({ action: "preview" });
    expect(hitAt(hits, 2, 19)).toEqual({ x: 2, y: 19, w: 7, h: 1, action: "key", value: "i" });
    expect(hitAt(hits, 123, 19)).toEqual({ x: 117, y: 19, w: 7, h: 1, action: "key", value: "?" });
    const keys = hits.filter((hit) => hit.action === "key" && hit.y > 0).map((hit) => hit.value);
    expect(keys).toEqual(["i", "d", "o", "s", "F", "f", "Tab", "q", "?"]);
  });

  test("worktree footer keys", () => {
    const { hits } = render(state({ tab: "worktrees", rows: AGENTS }), 140, 20);
    const keys = hits.filter((hit) => hit.action === "key" && hit.y > 0).map((hit) => hit.value);
    expect(keys).toEqual(["Enter", "a", "r", "R", "c", "o", "s", "p", "Tab", "q", "?"]);
  });

  test("filter and input prompts", () => {
    const filter = render(state({ rows: AGENTS, mode: "filter", filter: "api" }), 80, 12).hits;
    expect(hitAt(filter, 9, 11)).toEqual({ x: 9, y: 11, w: 12, h: 1, action: "key", value: "Enter" });
    expect(hitAt(filter, 23, 11)).toEqual({ x: 23, y: 11, w: 9, h: 1, action: "key", value: "Esc" });
    const input = render(state({ rows: AGENTS, mode: "input", config: { input_exit_key: "Ctrl+q" } }), 80, 12).hits;
    expect(hitAt(input, 42, 11)).toEqual({ x: 42, y: 11, w: 11, h: 1, action: "key", value: "Ctrl+q" });
  });

  test("diff files carry their line and diff keys their key", () => {
    const diff = { mode: "wip", lines: DIFF_LINES, files: DIFF_FILES, scroll: 0, added: 4, deleted: 1 };
    const { hits } = render(state({ rows: AGENTS, diff }), 100, 14);
    expect(hits.filter((hit) => hit.action === "file")).toEqual([
      { x: 76, y: 1, w: 23, h: 1, action: "file", value: 0 },
      { x: 76, y: 2, w: 23, h: 1, action: "file", value: 9 },
    ]);
    expect(hitAt(hits, 10, 5)).toMatchObject({ action: "preview" });
    expect(hits.filter((hit) => hit.action === "key").map((hit) => hit.value)).toEqual(["Tab", "a", "c", "m", "q", "?"]);
    const patch = render(state({ diff: { ...diff, mode: "patch", files: [] } }), 100, 14).hits;
    expect(patch.filter((hit) => hit.action === "key").map((hit) => hit.value)).toEqual(["y", "n", "u", "s", "o", "q", "?"]);
    const fresh = render(state({ diff: { ...diff, mode: "patch", files: [], canUndo: false } }), 100, 14).hits;
    expect(fresh.map((hit) => hit.value)).not.toContain("u");
  });

  test("dialog items and footer actions", () => {
    const { lines, hits } = render(state({ dialog: ADD }), 124, 34);
    const item = locate(lines, "fix/login-bug");
    expect(hitAt(hits, item.x, item.y)).toMatchObject({ action: "item", value: 2 });
    const keys = hits.filter((hit) => hit.action === "key" && hit.y > 0).map((hit) => hit.value);
    expect(keys).toEqual(["Enter", "Ctrl+b", "Ctrl+p", "Esc"]);
    const sweep = { kind: "sweep", title: "Sweep", lines: [], items: ["[x] one (merged)"], index: 0, footer: "Space toggle  Enter remove (1)  Esc cancel" };
    const sweepKeys = render(state({ dialog: sweep }), 100, 20).hits.filter((hit) => hit.action === "key");
    expect(sweepKeys.map((hit) => hit.value)).toEqual([" ", "Enter", "Esc"]);
  });
});

describe("colors", () => {
  const HEADERS = {
    default: "180;200;220",
    emberforge: "255;176;92",
    "glacier-signal": "118;187;255",
    "obsidian-pop": "255;64;196",
    "slate-garden": "138;167;190",
    "phosphor-arcade": "255;192;92",
    lasergrid: "46;243;255",
    mossfire: "172;196;118",
    "night-sorbet": "151;210;255",
    "graphite-code": "226;230;235",
    "festival-circuit": "69;211;255",
    "teal-drift": "180;190;200",
  };

  test.each(Object.entries(HEADERS))("theme %s colors the active tab", (theme, header) => {
    expect(render(state({ theme }), 40, 6).lines[0]).toStartWith(`  \x1b[0;1;38;2;${header}mAgents`);
  });

  test("theme names ignore case and punctuation, and light variants differ", () => {
    const tab = (/** @type {any} */ theme) => render(state({ theme }), 40, 6).lines[0];
    expect(tab("Glacier_Signal")).toBe(tab("glacier-signal"));
    expect(tab("GlacierSignal")).toBe(tab("glacier-signal"));
    expect(tab("default-light")).toStartWith("  \x1b[0;1;38;2;60;75;95mAgents");
    expect(tab("teal_drift_light")).toStartWith("  \x1b[0;1;38;2;52;70;100mAgents");
    expect(tab("no-such-theme")).toBe(tab("default"));
    expect(tab(undefined)).toBe(tab("default"));
    expect(render(state({ theme: undefined, config: { theme: "mossfire" } }), 40, 6).lines[0]).toBe(tab("mossfire"));
  });

  test("the selected row and current-session rows have their own backgrounds", () => {
    const { lines } = render(state({ rows: AGENTS, index: 1 }), 110, 18);
    expect(lines[4]).toStartWith("\x1b[0;38;2;120;225;213;48;2;40;48;62m▌");
    expect(lines[4]).not.toContain("48;2;24;34;46");
    expect(lines[5]).toStartWith("\x1b[0;48;2;24;34;46m  ");
    expect(lines[5]).toContain("\x1b[0;38;2;244;248;255;48;2;24;34;46mapi");
    expect(lines[3]).not.toContain("48;2");
    const scoped = render(state({ rows: AGENTS, index: 1, sessionOnly: true }), 110, 18).lines;
    expect(scoped[5]).not.toContain("48;2;24;34;46");
  });

  test("elapsed time warms with age and recedes at zero", () => {
    const time = (/** @type {number} */ elapsed) => render(state({ rows: [agent({ elapsed })] }), 80, 8).lines[3];
    expect(time(75)).toContain("\x1b[0;2;38;2;166;218;149;48;2;40;48;62m00:\x1b[0;38;2;166;218;149;48;2;40;48;62m01");
    expect(time(1900)).toContain("38;2;249;226;175;48;2;40;48;62m31");
    expect(time(9000)).toContain("\x1b[0;2;38;2;203;166;247;48;2;40;48;62m02:30:00");
  });

  test("the spinner follows the frame counter", () => {
    const status = (/** @type {number} */ spinner) => screen({ rows: [agent()], spinner }, 80, 8).split("\n")[3];
    expect(status(0)).toContain("🤖 ⠋");
    expect(status(3)).toContain("🤖 ⠸");
    expect(status(13)).toContain("🤖 ⠸");
    expect(screen({ rows: [agent({ git: null })], loading: true, spinner: 1 }, 80, 8).split("\n")[2]).toContain("Git ⠙");
  });
});

describe("untrusted text", () => {
  const HOSTILE = "\x1b[2J\x1b[H\x1b]0;owned\x07\x1b]8;;http://evil.test\x1b\\link\x1b]8;;\x1b\\\x9b31m\u202e\x00\r\x7f\x1bPq\x1b\\\x1bc\u2028";
  const UNSAFE = /[\x00-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069\ufeff]/;

  /** @param {string[]} lines */
  function expectSafe(lines) {
    for (const line of lines) {
      expect(line.replace(SGR, "")).not.toMatch(UNSAFE);
      expect(line).not.toContain("owned");
    }
  }

  const row = agent({
    host: `box${HOSTILE}`,
    project: `proj${HOSTILE}`,
    handle: `handle${HOSTILE}`,
    branch: `branch${HOSTILE}`,
    title: `title${HOSTILE}`,
    base: `base${HOSTILE}`,
    pr: { number: 1, title: `pr${HOSTILE}`, url: HOSTILE, state: "OPEN", checks: "pending", issues: `issue${HOSTILE}` },
  });
  const hostile = {
    rows: [row],
    filter: `filter${HOSTILE}`,
    message: `message${HOSTILE}`,
    project: `project${HOSTILE}`,
    preview: `one${HOSTILE}two\nthree${HOSTILE}`,
    config: { agent_columns: ["number", "project", "worktree", "machine", "git", "pr", "pr_title", "pr_issues", "status", "title"], input_exit_key: `Esc${HOSTILE}` },
  };

  test("no control sequence from data reaches the terminal", () => {
    for (const tab of /** @type {const} */ (["agents", "worktrees"])) {
      for (const mode of /** @type {const} */ (["normal", "filter", "input"])) {
        expectSafe(render(state({ ...hostile, tab, mode }), 160, 24).lines);
        expectSafe(render(state({ ...hostile, tab, mode, message: "" }), 160, 24).lines);
      }
    }
    const dialog = { kind: `menu${HOSTILE}`, title: `t${HOSTILE}`, lines: [`l${HOSTILE}`], items: [`i${HOSTILE}  k${HOSTILE}`], index: 0, query: `q${HOSTILE}`, footer: `y go${HOSTILE}  n no` };
    for (const kind of ["help", "palette", "menu", "kill", "close", "remove", "sweep", "add", "base", "project", dialog.kind]) {
      expectSafe(render(state({ ...hostile, dialog: { ...dialog, kind } }), 160, 24).lines);
    }
    for (const mode of /** @type {const} */ (["wip", "review", "patch"])) {
      const diff = { mode, lines: [`+a${HOSTILE}`, `diff --git a/x${HOSTILE} b/x${HOSTILE}`, `+++ b/x${HOSTILE}`], files: [{ path: `f${HOSTILE}`, line: 0 }], scroll: 0, added: 1, deleted: 0, title: `d${HOSTILE}`, comment: `c${HOSTILE}` };
      expectSafe(render(state({ ...hostile, diff }), 160, 24).lines);
      expectSafe(render(state({ ...hostile, message: "", diff: { ...diff, comment: undefined } }), 160, 24).lines);
    }
  });

  test("text survives around the sequences that were removed", () => {
    const out = screen({ rows: [agent({ title: "be\x1b[31mfore\x1b]0;x\x07 after" })] }, 100, 8);
    expect(out).toContain("before after");
  });

  test("preview colors are kept as colors and nothing else", () => {
    const preview = "\x1b[1;31mred\x1b[0m plain \x1b[?25l\x1b[10;10Hmoved\x1b[48;5;22m bg\n\x1b[34mblue";
    const { lines } = render(state({ rows: [agent()], preview }), 60, 12);
    expect(lines[7]).toContain("\x1b[0;1;31mred\x1b[0m plain moved\x1b[0;48;5;22m bg\x1b[0m");
    expect(lines[8]).toContain("\x1b[0;34;48;5;22mblue\x1b[0m");
    expect(lines.join("")).not.toMatch(/\x1b\[(?![0-9;]*m)/);
  });

  test("a row cannot add a line", () => {
    const { lines } = render(state({ rows: [agent({ title: "one\ntwo\r\nthree" })] }), 100, 8);
    expect(lines).toHaveLength(8);
    expect(lines[3].replace(SGR, "")).toContain("one two three");
  });
});

describe("wide glyphs", () => {
  /** The body lines of a preview holding `text`, in a screen `width` columns wide. */
  const body = (/** @type {string} */ text, /** @type {number} */ width) =>
    screen({ rows: [agent()], preview: text }, width, 12).split("\n")[7];

  test("a glyph that would cross the edge is left out whole", () => {
    expect(body("日本語日本語", 10)).toBe("│日本語日│");
    expect(body("日本語日本語", 9)).toBe("│日本語 │");
    expect(body("a日本語日本語", 10)).toBe("│a日本語 │");
  });

  test("emoji sequences and combining marks stay in one cell group", () => {
    expect(body("👨‍👩‍👧x", 10)).toBe("│👨‍👩‍👧x     │");
    expect(body("e\u0301e\u0301z", 10)).toBe("│e\u0301e\u0301z     │");
    expect(body("1️⃣x", 10)).toBe("│1️⃣x     │");
  });

  test("an ellipsis replaces whole glyphs", () => {
    const title = (/** @type {number} */ width) => screen({ rows: [agent({ title: "日本語日本語日本語", git: null })] }, width, 8).split("\n")[3];
    expect(title(60)).toEndWith("   日本語日本語…");
    expect(title(59)).toEndWith("   日本語日本…");
    expect(title(58)).toEndWith("   日本語日本…");
    expect(title(57)).toEndWith("   日本語日…");
  });

  test("a dialog edge over a wide glyph blanks the half it leaves", () => {
    const preview = "日".repeat(60);
    for (const width of [99, 100, 101]) {
      const { lines } = render(state({ rows: [agent()], preview, dialog: { kind: "kill", title: "Kill", lines: ["Kill?"], items: [], index: 0, footer: "y kill  n cancel" } }), width, 9);
      for (const line of lines) expect(columns(line.replace(SGR, ""))).toBe(width);
      expect(lines[5].replace(SGR, "")).toMatch(/日 ?╰─+╯ ?日/);
    }
  });
});

describe("geometry", () => {
  const diff = { mode: "wip", lines: DIFF_LINES, files: DIFF_FILES, scroll: 3, added: 4, deleted: 1 };
  /** @type {Array<[string, Partial<State>]>} */
  const SCENES = [
    ["empty agents", {}],
    ["agents", { rows: AGENTS, index: 2, preview: PREVIEW }],
    ["agents side by side", { rows: AGENTS, preview: PREVIEW, config: { layout: "side_by_side" } }],
    ["worktrees", { tab: "worktrees", rows: AGENTS, index: 1, preview: FIXTURE_LOG }],
    ["filter", { rows: AGENTS, mode: "filter", filter: "日本語" }],
    ["input", { rows: AGENTS, mode: "input" }],
    ["message", { rows: AGENTS, message: "Removed 日本語-branch" }],
    ["help", { rows: AGENTS, dialog: HELP }],
    ["palette", { rows: AGENTS, dialog: PALETTE }],
    ["add", { tab: "worktrees", rows: AGENTS, dialog: ADD }],
    ["menu", { rows: AGENTS, index: 3, dialog: { kind: "menu", title: "Agent actions", lines: [], items: ["Jump to agent  Enter"], index: 0, footer: "" } }],
    ["diff", { rows: AGENTS, diff }],
    ["patch", { rows: AGENTS, diff: { ...diff, mode: "patch", files: [], comment: "日本語" } }],
    ["diff with dialog", { rows: AGENTS, diff, dialog: HELP }],
  ];

  test.each(SCENES)("%s fills every size exactly", (_name, overrides) => {
    for (const width of [0, 1, 2, 3, 7, 12, 19, 20, 33, 40, 41, 57, 80, 81, 120, 200]) {
      for (const height of [0, 1, 2, 3, 4, 5, 8, 13, 24, 50]) {
        const { lines, hits, pageSize } = render(state(overrides), width, height);
        expect(lines).toHaveLength(height);
        for (const line of lines) {
          expect(line).not.toContain("\n");
          expect(columns(line.replace(SGR, ""))).toBe(width);
        }
        for (const hit of hits) {
          expect(hit.w).toBeGreaterThan(0);
          expect(hit.h).toBeGreaterThan(0);
          expect(hit.x).toBeGreaterThanOrEqual(0);
          expect(hit.y).toBeGreaterThanOrEqual(0);
          expect(hit.x + hit.w).toBeLessThanOrEqual(width);
          expect(hit.y + hit.h).toBeLessThanOrEqual(height);
        }
        expect(pageSize).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("odd sizes and missing fields do not throw", () => {
    expect(render(state(), Number.NaN, -3).lines).toEqual([]);
    expect(render(state(), 10.9, 2.9).lines).toHaveLength(2);
    const bare = render(/** @type {any} */ ({ tab: "agents", rows: [{ id: "x", path: "/w/x", status: "-" }], index: 5 }), 60, 10);
    expect(bare.lines).toHaveLength(10);
    expect(render(/** @type {any} */ ({ tab: "worktrees", dialog: { kind: "help" }, diff: null }), 60, 10).lines).toHaveLength(10);
    expect(render(/** @type {any} */ ({ diff: { mode: "wip" } }), 60, 10).lines).toHaveLength(10);
  });

  test("rendering does not change the state", () => {
    const view = state({ rows: AGENTS, index: 2, preview: PREVIEW, dialog: PALETTE });
    const before = structuredClone(view);
    render(view, 120, 30);
    expect(view).toEqual(before);
  });
});

const REFERENCE_AGENTS = `  Agents │ Worktrees   C Columns
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
#  Agent Project Worktree  Git   Status   Time       Title











┌ Preview ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│(no agent selected)                                                                                                       │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  i Input │ d Diff │ o PR │ 1-9 Jump │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ Tab Worktrees │ q Quit  ? Help`;

const REFERENCE_WORKTREES = `  Agents │ Worktrees   f Both   C Columns
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  #  Project   Worktree  Git   Mux  Age  Agent
▌ 1  fixture   main      -     -    <1m  -










┌ fixture ─────────────────────────────┐┌ Git Log ─────────────────────────────────────────────────────────────────────────┐
│Branch  main                          ││7f0a81a  14 seconds ago  init                                                     │
│Type    primary checkout              ││                                                                                  │
│Path    /work/fixture                 ││                                                                                  │
│Base    main                          ││                                                                                  │
│Mux     - none                        ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
└──────────────────────────────────────┘└──────────────────────────────────────────────────────────────────────────────────┘
  Enter Open │ a Add │ r Remove │ R Sweep │ c Close window │ o PR │ s Sort (natural) │ p Project │ q Quit            ? Help`;

const REFERENCE_HELP = `  Agents │ Worktrees   C Columns
────────────────────────────────────────╭ Dashboard ───────────────────────────────╮────────────────────────────────────────
#  Agent Project Worktree  Git   Status │                                          │
                                        │        ?  · Show help                    │
                                        │        q  · Quit                         │
                                        │      j/k  · Navigate up/down             │
                                        │    Enter  · Jump to agent                │
                                        │      Tab  · Switch view                  │
                                        │     Bksp  · Last agent                   │
                                        │        p  · Peek agent (keep popup)      │
                                        │        s  · Choose sort order            │
                                        │        F  · Toggle session filter        │
                                        │        f  · Toggle stale filter          │
                                        │        i  · Enter input mode             │
┌ Preview ──────────────────────────────│ Ctrl+u/d  · Scroll preview               │───────────────────────────────────────┐
│(no agent selected)                    │      +/-  · Resize preview               │                                       │
│                                       │        d  · View diff                    │                                       │
│                                       │        c  · Commit changes               │                                       │
│                                       │        m  · Merge branch                 │                                       │
│                                       │        b  · Change base branch           │                                       │
│                                       │        o  · Open PR in browser           │                                       │
│                                       │        O  · Open PR checks in browser    │                                       │
│                                       │        X  · Kill agent                   │                                       │
│                                       │        r  · Remove worktree              │                                       │
│                                       │        R  · Sweep cleanup                │                                       │
│                                       │        /  · Filter agents                │                                       │
│                                       │        T  · Cycle theme                  │                                       │
│                                       │        :  · Command palette              │                                       │
│                                       │      1-9  · Quick jump                   │                                       │
│                                       │                                          │                                       │
│                                       │                                          │                                       │
│                                       ╰ any key to close ────────────────────────╯                                       │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  i Input │ d Diff │ o PR │ 1-9 Jump │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ Tab Worktrees │ q Quit  ? Help`;

const REFERENCE_PALETTE = `  Agents │ Worktrees   C Columns
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
#  Agent Project Worktree  Git   Status   Time       Title







                           ╭ Command Palette ───────────────────────────────────────────────────╮
                           │ /_                                                                 │
                           │                                                                    │
                           │> Show help                                                       ? │
┌ Preview ─────────────────│  Quit                                                            q │──────────────────────────┐
│(no agent selected)       │  Switch to worktrees                                           Tab │                          │
│                          │  Jump to agent                                               Enter │                          │
│                          │  Last agent                                                   Bksp │                          │
│                          │  Peek agent                                                      p │                          │
│                          │  View diff                                                       d │                          │
│                          │                                                                    │                          │
│                          │ Enter run  Esc cancel                                              │                          │
│                          ╰────────────────────────────────────────────────────────────────────╯                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
│                                                                                                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  i Input │ d Diff │ o PR │ 1-9 Jump │ s Sort (priority) │ F Scope (all) │ f Stale (shown) │ Tab Worktrees │ q Quit  ? Help`;

const REFERENCE_ADD = `  Agents │ Worktrees   f Both   C Columns
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  #  Project   Worktree  Git   Mux  Age  Agent
▌ 1  fixture   main      -     -    <1m  -






                         ╭ Add Worktree ──────────────────────────────────────────────────────────╮
                         │ /_                                                                     │
                         │                                                                        │
                         │> feature-auth                                                          │
┌ fixture ───────────────│  feature-dashboard                                                     │────────────────────────┐
│Branch  main            │  fix/login-bug                                                         │                        │
│Type    primary checkout│  fix/logout-bug                                                        │                        │
│Path    /work/fixture   │  release/0.2.0                                                         │                        │
│Base    main            │  testb                                                                 │                        │
│Mux     - none          │ Worktree for existing branch 'feature-auth'                            │                        │
│                        │ Enter select  ^b base  ^p PRs  Esc cancel                              │                        │
│                        │                                                                        │                        │
│                        ╰ Base: feature-dashboard ───────────────────────────────────────────────╯                        │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
│                                      ││                                                                                  │
└──────────────────────────────────────┘└──────────────────────────────────────────────────────────────────────────────────┘
  Enter Open │ a Add │ r Remove │ R Sweep │ c Close window │ o PR │ s Sort (natural) │ p Project │ q Quit            ? Help`;
