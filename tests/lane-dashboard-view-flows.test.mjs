// Table customization and mouse flows on both tabs. The runtime, model, renderer,
// dialogs, input decoder and settings are real; only the services that reach
// hosts, agents and Git are faked. Clicks land where the text was drawn.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startTerminal, until } from "./dashboard-terminal.mjs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import * as settings from "../scripts/lib/dashboard/settings.mjs";

/** Long enough that no periodic work runs during a test. */
const NEVER = 600_000;
const TIMING = { tick: NEVER, refresh: NEVER, refreshTimeout: NEVER, preview: NEVER, logPreview: NEVER, status: NEVER, save: NEVER, busyNotice: NEVER, blindInput: NEVER, typeahead: 0 };
const HEADER_Y = 2;

const row = (handle, extra) => ({
  id: handle, handle, host: "local", project: "proj", path: `/w/${handle}`, branch: `br-${handle}`,
  merged: "unmerged", clean: true, window: true, record: "lane", main: false, base: null, ...extra,
});
const SNAPSHOT = {
  warnings: [],
  worktrees: [row("clone", { main: true }), row("alpha"), row("bravo")],
  agents: [row("alpha", { session: "s1", status: "working", title: "fix it" }), row("bravo", { session: "s2", status: "done", title: "ship it" })],
};

let root;
let open = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane view ")));
});
afterEach(async () => {
  for (const app of open.splice(0)) await app.quit();
  await rm(root, { recursive: true, force: true });
});

async function start(tab, config = {}) {
  const calls = [];
  const context = defaultContext({ cwd: root, dirs: { config: join(root, "config"), state: join(root, "state") } });
  const terminal = startTerminal(context, { tab }, {
    settings: {
      ...settings,
      loadSettings: async (ctx) => {
        const loaded = await settings.loadSettings(ctx);
        return { ...loaded, config: { ...loaded.config, close_on_jump: false, ...config } };
      },
    },
    data: { refresh: async () => structuredClone(SNAPSHOT) },
    metadata: { gitLog: async () => "" },
    actions: { capture: async () => "", act: async (_c, _m, action, target) => void calls.push([action, target.id]) },
    diff: {
      loadDiff: async (_c, target, _m, mode) => (calls.push(["diff", target.id]), { mode, lines: [], files: [], scroll: 0, added: 0, deleted: 0 }),
      diffEvent: async () => ({ type: "closeDiff" }),
    },
  }, TIMING, 100, 30);
  const { display } = terminal;
  const app = Object.assign(terminal, {
    calls,
    line: (y) => display.lines[y] ?? "",
    headers: () => app.line(HEADER_Y).trim().split(/\s+/),
    /** The first cell where `text` is drawn, at or after column `from` and below line `below`. */
    find(text, { from = 0, below = -1 } = {}) {
      const y = display.lines.findIndex((line, at) => at > below && line?.indexOf(text, from) >= 0);
      return y < 0 ? null : { x: app.line(y).indexOf(text, from), y };
    },
    async sees(text) {
      await until(() => app.find(text), `"${text}" in\n${display.lines.join("\n")}`);
    },
    /** Send an SGR mouse press on the text, as a terminal would. */
    async click(text, { button = 0, times = 1, ...within } = {}) {
      await until(() => app.find(text, within), `"${text}" to click`);
      const { x, y } = app.find(text, within);
      app.type(`\x1b[<${button};${x + 1};${y + 1}M`.repeat(times));
    },
    /** Where the table's rows are: right of its Worktree header and under it. */
    table() {
      return { from: app.line(HEADER_Y).indexOf("Worktree"), below: HEADER_Y };
    },
    rowY: (handle) => app.find(handle, app.table())?.y ?? -1,
    async shows(headers) {
      await until(() => app.headers().join() === headers.join(), `headers ${headers}`);
    },
    resize(columns) {
      display.columns = columns;
      display.emit("resize");
    },
  });
  open.push(app);
  await until(() => app.state && !app.state.loading && app.find("Agents"), "the first frame");
  // Input is accepted from a zero-delay timer queued before this one.
  await new Promise((done) => setTimeout(done, 0));
  return app;
}

async function restart(app, tab, config) {
  open = open.filter((other) => other !== app);
  await app.quit();
  return start(tab, config);
}

/** Open the picker by clicking its header button. */
async function openPicker(app) {
  await app.click("C Columns");
  await until(() => app.state.dialog?.kind === "columns" && app.find("Enter save"), "the column picker");
}

/** Click a picker entry, which toggles it, and wait for the box to flip on screen. */
async function toggle(app, label) {
  const was = app.find(`[x] ${label}`) ? "x" : " ";
  await app.click(`[${was}] ${label}`);
  await app.sees(`[${was === "x" ? " " : "x"}] ${label}`);
}

/** Hide Project and move `label` to the front, then save by clicking the footer. */
async function customize(app, label) {
  await openPicker(app);
  await toggle(app, "Project");
  await toggle(app, label);
  await toggle(app, label);
  app.type("K".repeat(app.state.dialog.index));
  await until(() => app.state.dialog.index === 0, `${label} at the top`);
  await app.click("Enter save");
  await until(() => !app.state.dialog, "the picker to close");
}

const WORKTREES = ["Mux", "#", "Worktree", "Git", "PR", "Age", "Agent"];
const AGENTS = ["Status", "#", "Agent", "Worktree", "Session", "Tab", "Machine", "Git", "PR", "Time", "Title"];

describe("column picker by mouse", () => {
  test("each tab keeps its own columns and order through a restart, until reset", async () => {
    let app = await start("worktrees");
    const stockWorktrees = app.headers();
    await app.click("Agents");
    await app.sees("fix it");
    const stockAgents = app.headers();

    await customize(app, "Status");
    await app.shows(AGENTS);
    const y = app.rowY("alpha");
    expect(app.line(y).indexOf("working")).toBeLessThan(app.line(y).indexOf("alpha"));
    expect(app.line(y).indexOf("alpha")).toBe(app.line(HEADER_Y).indexOf("Worktree"));
    expect(app.line(y).indexOf("fix it")).toBe(app.line(HEADER_Y).indexOf("Title"));
    expect(app.line(y)).not.toContain("proj");

    await app.click("Worktrees");
    await app.shows(stockWorktrees);
    await customize(app, "Mux");
    await app.shows(WORKTREES);
    const at = app.rowY("bravo");
    expect(app.line(at).indexOf("bravo")).toBe(app.line(HEADER_Y).indexOf("Worktree"));
    expect(app.line(at)).not.toContain("proj");

    app = await restart(app, "worktrees");
    await app.shows(WORKTREES);
    await app.click("Agents");
    await app.shows(AGENTS);

    await openPicker(app);
    app.type("r");
    await app.sees("[x] Project");
    await app.click("Enter save");
    await app.shows(stockAgents);
    app = await restart(app, "agents");
    await app.shows(stockAgents);
    await app.click("Worktrees");
    await app.shows(WORKTREES);
  });

  test("cancel changes nothing, and a narrow terminal hides chosen columns from the right", async () => {
    const app = await start("worktrees");
    await customize(app, "Mux");
    await app.shows(WORKTREES);
    await openPicker(app);
    await toggle(app, "Git");
    await app.click("Esc cancel");
    await until(() => !app.state.dialog, "the picker to close");
    expect(app.state.worktreeColumns).toContain("git");
    await app.shows(WORKTREES);

    app.resize(32);
    await until(() => app.headers().length > 1 && app.headers().length < WORKTREES.length, "columns to drop");
    const kept = app.headers();
    expect(kept.length).toBeGreaterThan(1);
    expect(kept).toEqual(WORKTREES.slice(0, kept.length));

    await app.click("bravo", { times: 2, ...app.table() });
    await until(() => app.calls.length === 1, "a jump");
    expect(app.calls).toEqual([["jump", "bravo"]]);
    app.resize(100);
    await app.shows(WORKTREES);
  });
});

describe("worktree view filter by mouse", () => {
  /** The worktrees whose rows are on screen. */
  const listed = (app) => SNAPSHOT.worktrees.map((r) => r.id).filter((id) => app.rowY(id) > 0).sort();

  test("clicking the view name cycles the rows and the choice survives a restart", async () => {
    let app = await start("worktrees");
    await app.click("f Both");
    await app.sees("Primary only");
    expect(listed(app)).toEqual(["clone"]);
    await app.click("Primary only");
    await app.sees("Linked only");
    expect(listed(app)).toEqual(["alpha", "bravo"]);

    app = await restart(app, "worktrees");
    await app.sees("Linked only");
    expect(listed(app)).toEqual(["alpha", "bravo"]);
    await app.click("Agents");
    await app.sees("fix it");
    expect(app.find("Linked only")).toBeNull();
    expect(listed(app)).toEqual(["alpha", "bravo"]);
    await app.click("Worktrees");
    await app.click("Linked only");
    await app.sees("f Both");
    expect(listed(app)).toHaveLength(3);
  });

  for (const layout of ["stacked", "side_by_side"]) {
    test(`filtered rows act on the row that was clicked (${layout})`, async () => {
      const config = { layout, preview_size: 30 };
      const app = await start("worktrees", config);
      await app.click("f Both");
      await app.click("Primary only");
      await app.sees("Linked only");
      const [first, second] = app.state.rows.map((r) => r.id);

      await app.click(second, { times: 2, ...app.table() });
      await until(() => app.calls.length === 1, "a jump");

      await app.click(first, { button: 2, ...app.table() });
      await until(() => app.state.dialog?.items?.length, "the row menu");
      const { items, entries } = app.state.dialog;
      // "Close window", by its key, so that renaming the entry does not break this.
      await app.click(items[entries.findIndex((entry) => entry.key === "c")].split(/\s{2,}/)[0]);
      await until(() => app.state.dialog?.kind === "close" && app.find(`br-${first}`), "a question about the clicked row");
      await app.click(app.state.dialog.footer.split(/\s{2,}/)[0]);
      await until(() => app.calls.length === 2, "the window to close");
      expect(app.calls).toEqual([["jump", second], ["close", first]]);
    });
  }
});
