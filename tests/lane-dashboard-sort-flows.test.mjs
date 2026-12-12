// The sort picker and the Session and Tab columns, typed and clicked into the real runtime,
// renderer, dialogs, settings and config files. Only scans, captures and git are faked.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { startTerminal, until } from "./dashboard-terminal.mjs";

/** Long enough that no periodic work runs during a test. */
const NEVER = 600_000;
const TIMING = { tick: NEVER, refresh: NEVER, refreshTimeout: NEVER, preview: NEVER, logPreview: NEVER, status: NEVER, save: NEVER, busyNotice: NEVER, blindInput: NEVER, typeahead: 0 };
const HEADER_Y = 2;

const row = (handle, extra) => ({
  id: handle, handle, host: "local", project: "proj", path: `/w/${handle}`, branch: handle,
  merged: "unmerged", clean: true, window: true, record: "lane", main: false, base: null, ...extra,
});
const agent = (handle, extra) => row(handle, { session: `ref-${handle}`, status: "working", elapsed: 10, title: "", ...extra });

/** Priority, session and tab each put these in a different order. */
const NAMED = [
  agent("alpha", { order: 0, sessionName: "work", tabName: "Zed" }),
  agent("bravo", { order: 1, sessionName: "Home", tabName: "api", status: "waiting" }),
  agent("charlie", { order: 2, sessionName: "home", tabName: "Build", status: "done" }),
  agent("delta", { order: 3 }),
  agent("echo", { order: 4, sessionName: "work", tabName: "api" }),
];
const WORKTREES = [row("older", { age_secs: 900 }), row("newer", { age_secs: 10 })];
const HANDLES = [...NAMED, ...WORKTREES].map((entry) => entry.handle);

let root;
let open = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane sort ")));
});
afterEach(async () => {
  for (const app of open.splice(0)) await app.quit();
  await rm(root, { recursive: true, force: true });
});

const prefs = async () => JSON.parse(await readFile(join(root, "state", "dashboard.json"), "utf8"));

async function configure(yaml) {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "config.yaml"), yaml);
}

async function start({ agents = NAMED, tab = "agents", columns = 140 } = {}) {
  const context = defaultContext({ cwd: root, dirs: { config: join(root, "config"), state: join(root, "state") } });
  const terminal = startTerminal(context, { tab }, {
    data: { refresh: async () => structuredClone({ agents, worktrees: WORKTREES, warnings: [] }) },
    metadata: { gitLog: async () => "" },
    actions: { capture: async () => "", act: async () => {} },
  }, TIMING, columns, 40);
  const { display } = terminal;
  const line = (y) => display.lines[y] ?? "";
  /** The handle drawn under the Worktree header on a line, if that line is a table row. */
  const handleOn = (text) => {
    const word = text.slice(line(HEADER_Y).indexOf("Worktree")).split(/\s/)[0];
    return HANDLES.includes(word) ? word : null;
  };
  const app = Object.assign(terminal, {
    line,
    headers: () => line(HEADER_Y).trim().split(/\s+/),
    order: () => display.lines.slice(HEADER_Y + 1).map(handleOn).filter(Boolean).join(" "),
    selected: () => handleOn(display.lines.find((text) => text?.startsWith("▌")) ?? ""),
    find(text) {
      const y = display.lines.findIndex((drawn) => drawn?.includes(text));
      return y < 0 ? null : { x: line(y).indexOf(text), y };
    },
    async sees(text) {
      await until(() => app.find(text), `"${text}" in\n${display.lines.join("\n")}`);
    },
    async shows(order) {
      await until(() => app.order() === order, `rows ${order} in\n${display.lines.join("\n")}`);
    },
    async click(text) {
      await app.sees(text);
      const { x, y } = app.find(text);
      app.type(`\x1b[<0;${x + 1};${y + 1}M`);
    },
    async picking() {
      await until(() => app.state.dialog?.kind === "sort" && app.find("Enter sort"), "the sort picker");
    },
    async picked() {
      await until(() => !app.state.dialog && !app.find("Enter sort"), "the picker to close");
    },
    async clickEntry(label) {
      const entry = new RegExp(`│[ >] (?=${label}\\b[^│]*\\s\\w *│)`);
      const y = display.lines.findIndex((drawn) => entry.test(drawn ?? ""));
      const match = entry.exec(line(y));
      app.type(`\x1b[<0;${match.index + match[0].length + 1};${y + 1}M`);
    },
    /** The picker's entries as drawn: label, then its key. */
    entries() {
      return display.lines.flatMap((drawn) => {
        const match = /│[ >]{2}(\w+(?: \(current\))?)\s+(\w) *│/.exec(drawn ?? "");
        return match ? [`${match[2]} ${match[1]}`] : [];
      });
    },
  });
  open.push(app);
  await until(() => app.state && !app.state.loading && app.find("Agents") && app.order() !== "", "the first rows");
  // Input is accepted from a zero-delay timer queued before this one.
  await new Promise((done) => setTimeout(done, 0));
  return app;
}

async function quit(app) {
  open = open.filter((other) => other !== app);
  await app.quit();
}

const PRIORITY = "bravo charlie alpha delta echo";
const SESSION = "bravo charlie echo alpha delta";
const TAB = "bravo echo charlie alpha delta";

describe("sort picker", () => {
  test("s lists every agent sort with its key and marks the current one", async () => {
    const app = await start();
    app.type("s");
    await app.picking();
    expect(app.find("Sort agents")).not.toBeNull();
    expect(app.entries()).toEqual(["p Priority (current)", "o Project", "r Recency", "n Natural", "s Session", "t Tab"]);
  });

  test("a sort key reorders the rows and keeps the same agent selected", async () => {
    const app = await start();
    await app.shows(PRIORITY);
    app.type("jj");
    await until(() => app.selected() === "alpha", "alpha selected");
    for (const [key, order, mode] of [["s", SESSION, "session"], ["t", TAB, "tab"], ["p", PRIORITY, "priority"]]) {
      app.type(`s${key}`);
      await app.shows(order);
      await app.picked();
      expect(app.selected()).toBe("alpha");
      expect(app.state.sort).toBe(mode);
      await app.sees(`Sort: ${mode}`);
    }
  });

  test("arrows and j or k move from the current entry, and Enter takes it", async () => {
    const app = await start();
    app.type("s\x1b[B\x1b[Bjk\r"); // priority: down two, down one more and back, to recency
    await until(() => app.state.sort === "recency", "recency");
    app.type("s");
    await app.picking();
    expect(app.entries()).toContain("r Recency (current)");
    app.type("\x1b[A\r");
    await until(() => app.state.sort === "project", "project");
  });

  test("Esc and q cancel without reordering or saving", async () => {
    const app = await start();
    for (const cancel of ["\x1b", "q"]) {
      app.type("s\x1b[B");
      await app.picking();
      app.type(cancel);
      await app.picked();
      expect(app.order()).toBe(PRIORITY);
      expect(app.code).toBeUndefined();
    }
    await quit(app);
    await expect(prefs()).rejects.toThrow("ENOENT");
  });

  test("the mouse opens it from the footer, picks an entry and cancels", async () => {
    const app = await start();
    await app.click("s Sort");
    await app.picking();
    await app.click("Esc cancel");
    await app.picked();
    expect(app.order()).toBe(PRIORITY);
    await app.click("s Sort");
    await app.picking();
    await app.clickEntry("Session");
    await app.shows(SESSION);
    await app.sees("Sort: session");
  });

  test("the palette opens it and help names its key", async () => {
    const app = await start();
    app.type("?");
    await app.sees("s  · Choose sort order");
    app.type("\x1b");
    await until(() => !app.state.dialog, "help to close");
    app.type(":sort order\r");
    await app.picking();
    app.type("t");
    await app.shows(TAB);
  });

  test("each tab offers its own sorts and remembers its own across restarts", async () => {
    let app = await start();
    app.type("ss");
    await app.shows(SESSION);
    app.type("\t");
    await app.shows("older newer");
    app.type("s");
    await app.picking();
    expect(app.find("Sort worktrees")).not.toBeNull();
    expect(app.entries()).toEqual(["n Natural (current)", "a Age"]);
    app.type("a");
    await app.shows("newer older");
    await quit(app);
    expect(await prefs()).toMatchObject({ sort: "session", worktreeSort: "age" });

    app = await start();
    await app.shows(SESSION);
    await app.sees("s Sort (session)");
    app.type("\t");
    await app.shows("newer older");
    app.type("s");
    await app.picking();
    expect(app.entries()).toContain("a Age (current)");
  });

  test.each([["session", SESSION], ["tab", TAB]])("config sort_mode %s sets the starting order", async (mode, order) => {
    await configure(`dashboard:\n  sort_mode: ${mode}\n`);
    const app = await start();
    await app.shows(order);
  });
});

describe("Session and Tab columns", () => {
  test("follow Worktree by default, with a dash for a missing name", async () => {
    const app = await start();
    expect(app.headers().slice(0, 6)).toEqual(["#", "Agent", "Project", "Worktree", "Session", "Tab"]);
    const drawn = app.line(app.find("delta").y);
    expect(drawn.slice(app.line(HEADER_Y).indexOf("Session"))).toMatch(/^- +- /);
  });

  test("stay away until a row has a name, and never show the session reference", async () => {
    const app = await start({ agents: [agent("alpha", {}), agent("bravo", {})] });
    expect(app.headers()).not.toContain("Session");
    expect(app.headers()).not.toContain("Tab");
    expect(app.text()).not.toContain("ref-alpha");
  });

  test("a custom config layout is left as written and can place them", async () => {
    await configure("dashboard:\n  agent_columns: [worktree, status, title]\n");
    let app = await start();
    expect(app.headers()).toEqual(["Worktree", "Status", "Title"]);
    await quit(app);
    await configure("dashboard:\n  agent_columns: [tab, worktree, session]\n");
    app = await start();
    expect(app.headers()).toEqual(["Tab", "Worktree", "Session"]);
  });

  test("a layout saved without them stays without them, and the picker can add them", async () => {
    await mkdir(join(root, "state"), { recursive: true });
    await writeFile(join(root, "state", "dashboard.json"), JSON.stringify({ agentColumns: ["worktree", "status"] }));
    const app = await start();
    expect(app.headers()).toEqual(["Worktree", "Status"]);
    app.type("C");
    await app.sees("[ ] Session");
    await app.click("[ ] Session");
    await app.sees("[x] Session");
    await app.click("Enter save");
    await until(() => app.headers().join() === "Worktree,Status,Session", "the added column");
  });

  test("Worktrees never offers them", async () => {
    const app = await start({ tab: "worktrees" });
    app.type("C");
    await app.sees("[x] Worktree");
    expect(app.find("] Session")).toBeNull();
    expect(app.find("] Tab")).toBeNull();
  });

  test("long and hostile names are cut and made safe", async () => {
    const app = await start({
      agents: [agent("alpha", { sessionName: "s".repeat(60), tabName: "be\x1b]0;x\x07fore\x1b[2J\nafter" })],
    });
    await app.sees(`${"s".repeat(19)}…`);
    expect(app.text()).not.toContain("s".repeat(21));
    expect(app.find("before after")).not.toBeNull();
    expect(app.display.writes.join("")).not.toContain("\x1b]0;x");
  });

  test("a narrow terminal drops them before the other default columns", async () => {
    const app = await start({ columns: 66 });
    expect(app.headers()).toContain("Project");
    expect(app.headers()).not.toContain("Session");
    expect(app.headers()).not.toContain("Tab");
  });
});
