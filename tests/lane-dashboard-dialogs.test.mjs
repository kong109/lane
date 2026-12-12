import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { dialogEvent, openDialog } from "../scripts/lib/dashboard/dialogs.mjs";

const COMMANDS = [
  { key: "?", label: "Show help" },
  { key: "q", label: "Quit" },
  { key: "j/k", label: "Navigate up/down" },
  { key: "Enter", label: "Jump to agent" },
  { key: "Tab", label: "Switch view" },
  { key: "Bksp", label: "Last agent" },
  { key: "p", label: "Peek agent" },
  { key: "d", label: "View diff" },
  { key: "c", label: "Commit changes" },
  { key: "o", label: "Open PR in browser" },
  { key: "X", label: "Kill agent" },
  { key: "r", label: "Remove worktree" },
  { key: "Ctrl+u/d", label: "Scroll preview" },
  { key: "1-9", label: "Quick jump" },
];

function row(overrides = {}) {
  return {
    id: "w-feat-a",
    host: "local",
    project: "lane",
    handle: "feat-a",
    path: "/repo__worktrees/feat-a",
    branch: "feat-a",
    merged: "unmerged",
    clean: true,
    age_secs: 90,
    window: true,
    status: "-",
    record: "lane",
    stale: false,
    main: false,
    kept: false,
    lane: null,
    mux: "tmux",
    session: null,
    cwd: "/repo",
    title: "",
    elapsed: null,
    kind: null,
    current: false,
    order: 0,
    base: "main",
    git: null,
    pr: null,
    ...overrides,
  };
}

const MAIN = row({ id: "w-main", handle: null, path: "/repo", branch: "main", main: true });

function makeState(overrides = {}) {
  const worktrees = overrides.worktrees ?? [MAIN, row()];
  return {
    tab: "worktrees",
    mode: "normal",
    project: null,
    baseByProject: {},
    snapshot: { worktrees, agents: [], warnings: [] },
    rows: worktrees,
    index: worktrees.length - 1,
    message: "",
    dialog: null,
    diff: null,
    ...overrides,
  };
}

function pr(number, title, extra = {}) {
  return {
    number,
    state: "OPEN",
    headRefName: `pr-${number}`,
    headRefOid: "abc",
    isCrossRepository: false,
    baseRefName: "main",
    isDraft: false,
    headRepositoryOwner: { login: "octo" },
    title,
    author: { login: "octo" },
    ...extra,
  };
}

/**
 * Services with a scripted git and gh, recording every action, progress line and command.
 */
function makeServices(options = {}) {
  const calls = { act: [], progress: [], exec: [], ioFor: [] };
  const branches = options.branches ?? ["feat-a", "feat-b", "fix/login", "main"];
  const exec = async (argv) => {
    calls.exec.push(argv);
    if (options.exec) return options.exec(argv);
    if (argv[0] === "gh") return { code: 0, stdout: JSON.stringify(options.prs ?? []), stderr: "" };
    if (argv.includes("for-each-ref")) return { code: 0, stdout: `${branches.join("\n")}\n`, stderr: "" };
    if (argv.includes("status")) return { code: 0, stdout: options.status ?? "", stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected command" };
  };
  const io = { os: "linux", exec };
  return {
    calls,
    context: {
      cwd: options.cwd ?? "/elsewhere",
      local: io,
      async ioFor(host, mux) {
        calls.ioFor.push([host, mux]);
        return io;
      },
    },
    mux: "rex",
    commands: () => options.commands ?? COMMANDS,
    async act(action, target, opts) {
      calls.act.push({ action, target, options: opts });
      return options.act?.(action, target, opts);
    },
    progress: (text) => calls.progress.push(text),
  };
}

const key = (name) => ({ type: "key", key: name, raw: "" });
const paste = (text) => ({ type: "paste", text });

async function press(state, services, ...names) {
  let effect = null;
  for (const name of names) effect = await dialogEvent(state, key(name), services);
  return effect;
}

async function type(state, services, text) {
  return press(state, services, ...text);
}

test("W lets users revisit scan warnings and read each affected path", async () => {
  const state = { snapshot: { warnings: ["host: first", "host: second"] } };
  await openDialog(state, "warnings", makeServices());
  expect(state.dialog.lines).toEqual(["host: first"]);
  await dialogEvent(state, { type: "key", key: "j" }, makeServices());
  expect(state.dialog.lines).toEqual(["host: second"]);
  await dialogEvent(state, { type: "key", key: "Esc" }, makeServices());
  expect(state.dialog).toBeNull();
});

describe("column picker", () => {
  test("starts from configuration, toggles and moves columns, applies to one tab, and resets", async () => {
    const state = makeState({ config: { worktree_columns: ["git", "worktree", "mux"] }, agentColumns: ["title"] });
    const services = makeServices();
    await openDialog(state, "columns", services);
    expect(state.dialog.items.slice(0, 3)).toEqual(["[x] Git", "[x] Worktree", "[x] Mux"]);
    await press(state, services, "J", "j", " ", "Enter");
    expect(state.worktreeColumns).toEqual(["worktree", "git"]);
    expect(state.agentColumns).toEqual(["title"]);
    await openDialog(state, "columns", services);
    await press(state, services, " ", "Esc");
    expect(state.worktreeColumns).toEqual(["worktree", "git"]);
    await openDialog(state, "columns", services);
    await press(state, services, "r", "Enter");
    expect(state.worktreeColumns).toBeNull();
  });

  test("offers all agent columns and keeps at least one selected even on an empty tab", async () => {
    const state = makeState({ tab: "agents", rows: [], agentColumns: ["title"] });
    const services = makeServices();
    await openDialog(state, "columns", services);
    expect(state.dialog.items).toContain("[ ] Prompt");
    expect(state.dialog.items).not.toContain("[ ] Mux");
    await press(state, services, " ");
    expect(state.dialog.items[0]).toBe("[x] Title");
    const machine = state.dialog.items.indexOf("[ ] Machine");
    await dialogEvent(state, { type: "item", index: machine }, services);
    await press(state, services, "Enter");
    expect(state.agentColumns).toEqual(["title", "machine"]);
  });
});

describe("help", () => {
  test("lists every shortcut under the title of the active view", async () => {
    const state = makeState({ tab: "agents" });
    await openDialog(state, "help", makeServices());
    expect(state.dialog).toMatchObject({ kind: "help", title: "Dashboard", items: [], footer: "any key to close" });
    expect(state.dialog.lines).toHaveLength(COMMANDS.length);
    expect(state.dialog.lines[0]).toBe("       ?  · Show help");
    expect(state.dialog.lines[2]).toBe("     j/k  · Navigate up/down");
  });

  test.each([
    [{ tab: "worktrees" }, "Worktrees"],
    [{ tab: "agents", mode: "input" }, "Input Mode"],
    [{ tab: "agents", mode: "filter" }, "Filter"],
    [{ diff: { mode: "wip" } }, "Diff View"],
    [{ diff: { mode: "patch" } }, "Patch Mode"],
  ])("titles the help for %j", async (overrides, title) => {
    const state = makeState(overrides);
    await openDialog(state, "help", makeServices());
    expect(state.dialog.title).toBe(title);
  });

  test("closes on any key but not on a paste", async () => {
    const state = makeState();
    const services = makeServices();
    await openDialog(state, "help", services);
    expect(await dialogEvent(state, paste("x"), services)).toBeNull();
    expect(state.dialog).not.toBeNull();
    expect(await press(state, services, "x")).toBeNull();
    expect(state.dialog).toBeNull();
  });
});

describe("palette", () => {
  async function open(options) {
    const state = makeState({ tab: "agents" });
    const services = makeServices(options);
    await openDialog(state, "palette", services);
    return { state, services };
  }

  test("offers the commands one key can run and leaves out multi-key help rows", async () => {
    const { state } = await open();
    expect(state.dialog).toMatchObject({ kind: "palette", title: "Command Palette", query: "", index: 0 });
    expect(state.dialog.items).toHaveLength(COMMANDS.length - 3);
    expect(state.dialog.items[0]).toMatch(/^Show help\s+\?$/);
    expect(state.dialog.items.join("\n")).not.toContain("Navigate");
    expect(state.dialog.items.join("\n")).not.toContain("Quick jump");
  });

  test("filters as the user types, including j and k, and ranks prefixes first", async () => {
    const { state, services } = await open();
    await type(state, services, "k");
    expect(state.dialog.query).toBe("k");
    expect(state.dialog.items.map((item) => item.replace(/\s+\S+$/, ""))).toEqual(["Kill agent", "Peek agent", "Remove worktree"]);
    await press(state, services, "Ctrl+u");
    await type(state, services, "jump");
    expect(state.dialog.items[0]).toMatch(/^Jump to agent\s+Enter$/);
  });

  test("runs the chosen command as its key and closes", async () => {
    const { state, services } = await open();
    await type(state, services, "last");
    expect(await press(state, services, "Enter")).toEqual({ type: "key", key: "Backspace" });
    expect(state.dialog).toBeNull();
  });

  test("moves with arrows and Ctrl+n and Ctrl+p without leaving the list", async () => {
    const { state, services } = await open();
    await press(state, services, "Up");
    expect(state.dialog.index).toBe(0);
    await press(state, services, "Down", "Ctrl+n", "Ctrl+p");
    expect(state.dialog.index).toBe(1);
    expect(await press(state, services, "Enter")).toEqual({ type: "key", key: "q" });
  });

  test("edits the query with paste, Backspace and Ctrl+w", async () => {
    const { state, services } = await open();
    await dialogEvent(state, paste("\n  open \u001b[31mpr\nsecond line"), services);
    expect(state.dialog.query).toBe("open [31mpr");
    await press(state, services, "Ctrl+w");
    expect(state.dialog.query).toBe("open");
    await press(state, services, "Backspace");
    expect(state.dialog.query).toBe("ope");
    expect(state.dialog.items).toHaveLength(1);
  });

  test("does nothing on Enter when no command matches, and closes on Esc", async () => {
    const { state, services } = await open();
    await type(state, services, "zzz");
    expect(state.dialog.items).toEqual([]);
    expect(state.dialog.lines).toEqual(["No matching commands."]);
    expect(await press(state, services, "Enter")).toBeNull();
    expect(state.dialog).not.toBeNull();
    await press(state, services, "Esc");
    expect(state.dialog).toBeNull();
  });

  test("strips terminal controls from command text", async () => {
    const { state } = await open({ commands: [{ key: "x", label: "Evil\u001b[2J\u0007 label" }] });
    expect(state.dialog.items).toEqual(["Evil [2J label  x"]);
  });
});

describe("menu", () => {
  const AGENT = row({ id: "a-1", status: "working", session: "s:1" });

  async function open(overrides = {}) {
    const state = makeState({ tab: "agents", rows: [AGENT, row({ id: "a-2" })], index: 0, ...overrides });
    const services = makeServices();
    await openDialog(state, "menu", services);
    return { state, services };
  }

  test("offers the row actions the model lists, in menu order", async () => {
    const { state } = await open();
    expect(state.dialog).toMatchObject({ kind: "menu", title: "Agent actions", index: 0 });
    expect(state.dialog.items.map((item) => item.split(/\s{2,}/)[0])).toEqual([
      "Jump to agent", "Peek agent", "View diff", "Open PR in browser", "Remove worktree", "Kill agent",
    ]);
  });

  test("titles the worktree menu and drops agent-only actions", async () => {
    const { state } = await open({ tab: "worktrees" });
    expect(state.dialog.title).toBe("Worktree actions");
    expect(state.dialog.items.join("\n")).not.toContain("Kill agent");
  });

  test("runs the highlighted action on Enter and a listed action on its key", async () => {
    const first = await open();
    expect(await press(first.state, first.services, "j", "Down", "k", "Enter")).toEqual({ type: "key", key: "p" });
    expect(first.state.dialog).toBeNull();

    const second = await open();
    expect(await press(second.state, second.services, "z")).toBeNull();
    expect(second.state.dialog).not.toBeNull();
    expect(await press(second.state, second.services, "X")).toEqual({ type: "key", key: "X" });
  });

  test("refuses to run when the selection moved off the row it opened for", async () => {
    const { state, services } = await open();
    state.index = 1;
    expect(await press(state, services, "Enter")).toBeNull();
    expect(state.dialog).toBeNull();
    expect(state.message).toContain("selection changed");
  });

  test("closes on Esc and q, and does not open without a row", async () => {
    for (const name of ["Esc", "q"]) {
      const { state, services } = await open();
      expect(await press(state, services, name)).toBeNull();
      expect(state.dialog).toBeNull();
    }
    const { state } = await open({ rows: [] });
    expect(state.dialog).toBeNull();
  });
});

describe("kill and close confirmations", () => {
  const AGENT = row({ id: "a-1", status: "working", session: "s:1" });

  test("kills the agent the dialog opened for, even after the selection moves", async () => {
    const state = makeState({ tab: "agents", rows: [AGENT, row({ id: "a-2", handle: "other" })], index: 0 });
    const services = makeServices();
    await openDialog(state, "kill", services);
    expect(state.dialog).toMatchObject({
      kind: "kill",
      lines: ["Kill working agent 'feat-a'?"],
      items: [],
      footer: "y kill  n cancel",
    });
    state.index = 1;
    expect(await press(state, services, "y")).toEqual({ type: "refresh" });
    expect(services.calls.act).toEqual([{ action: "kill", target: AGENT, options: {} }]);
    expect(state.dialog).toBeNull();
    expect(state.message).toBe("Killed agent 'feat-a'");
  });

  test("cancels on any other key and never confirms from a paste", async () => {
    const state = makeState({ tab: "agents", rows: [AGENT], index: 0 });
    const services = makeServices();
    await openDialog(state, "kill", services);
    expect(await dialogEvent(state, paste("y"), services)).toBeNull();
    expect(state.dialog).not.toBeNull();
    expect(await press(state, services, "n")).toBeNull();
    expect(state.dialog).toBeNull();
    expect(services.calls.act).toEqual([]);
  });

  test("reports a failed kill and still asks for a refresh", async () => {
    const state = makeState({ tab: "agents", rows: [AGENT], index: 0 });
    const services = makeServices({
      act() {
        throw new Error("pane is gone\u001b[0m\nsecond line");
      },
    });
    await openDialog(state, "kill", services);
    expect(await press(state, services, "y")).toEqual({ type: "refresh" });
    expect(state.message).toBe("Failed to kill agent 'feat-a': pane is gone [0m second line");
  });

  test("closes a worktree's window after a yes", async () => {
    const state = makeState();
    const services = makeServices({ act: () => "window closed" });
    await openDialog(state, "close", services);
    expect(state.dialog.lines[0]).toBe("Close the window for 'feat-a'?");
    expect(await press(state, services, "y")).toEqual({ type: "refresh" });
    expect(services.calls.act[0]).toMatchObject({ action: "close", target: { id: "w-feat-a" } });
    expect(state.message).toBe("window closed");
  });

  test("refuses to close when there is no window or the row is the main worktree", async () => {
    const state = makeState({ worktrees: [MAIN, row({ window: false })] });
    await openDialog(state, "close", makeServices());
    expect(state.dialog).toBeNull();
    expect(state.message).toBe("No window is open for 'feat-a'.");
    state.index = 0;
    await openDialog(state, "close", makeServices());
    expect(state.dialog).toBeNull();
    expect(state.message).toContain("main worktree");
  });
});

describe("remove", () => {
  test("untracked remote rows cannot be removed individually or by cleanup", async () => {
    const remote = row({ host: "box", record: "untracked", merged: "merged" });
    const state = makeState({ worktrees: [MAIN, remote] });
    const services = makeServices();
    await openDialog(state, "remove", services);
    expect(state.dialog).toBeNull();
    expect(state.message).toContain("on 'box'");
    await openDialog(state, "sweep", services);
    expect(state.dialog.candidates).toEqual([]);
    expect(services.calls.act).toEqual([]);
  });

  test("removes a clean worktree after y and deletes the branch by default", async () => {
    const state = makeState();
    const services = makeServices();
    await openDialog(state, "remove", services);
    expect(state.dialog).toMatchObject({
      kind: "remove",
      lines: ["Remove feat-a?", "local · /repo__worktrees/feat-a", "Has unmerged commits.", "Branch will be deleted."],
      footer: "y remove  n cancel  k keep branch",
    });
    expect(await press(state, services, "y")).toEqual({ type: "refresh" });
    expect(services.calls.act).toEqual([
      { action: "remove", target: state.rows[1], options: { keepBranch: false, force: false } },
    ]);
    expect(services.calls.progress).toEqual(["Removing 'feat-a'..."]);
    expect(state.message).toBe("Removed 'feat-a'");
  });

  test("toggles keeping the branch with k", async () => {
    const state = makeState({ worktrees: [MAIN, row({ merged: "merged" })] });
    const services = makeServices();
    await openDialog(state, "remove", services);
    await press(state, services, "k");
    expect(state.dialog.lines).toEqual(["Remove feat-a?", "local · /repo__worktrees/feat-a", "Branch will be kept."]);
    expect(state.dialog.footer).toBe("y remove  n cancel  k delete branch");
    await press(state, services, "y");
    expect(services.calls.act[0].options).toEqual({ keepBranch: true, force: false });
  });

  test("keeps the branch by default when merge status is unknown", async () => {
    const state = makeState({ worktrees: [MAIN, row({ merged: null })] });
    const services = makeServices();
    await openDialog(state, "remove", services);
    expect(state.dialog.lines).toContain("Could not verify whether this branch was merged.");
    await press(state, services, "y");
    expect(services.calls.act[0].options.keepBranch).toBe(true);
  });

  test("makes a dirty worktree arm force before y works", async () => {
    const state = makeState();
    const services = makeServices({ status: " M file.txt\0" });
    await openDialog(state, "remove", services);
    expect(state.dialog.lines).toContain("Has uncommitted changes.");
    expect(state.dialog.footer).toBe("f force  n cancel  k keep branch");
    expect(await press(state, services, "y")).toBeNull();
    expect(state.dialog).not.toBeNull();
    expect(services.calls.act).toEqual([]);
    await press(state, services, "f");
    expect(state.dialog.footer).toBe("y confirm force  n cancel  k keep branch");
    expect(await press(state, services, "y")).toEqual({ type: "refresh" });
    expect(services.calls.act[0].options).toEqual({ keepBranch: false, force: true });
  });

  test("guards a kept worktree without forcing past git's own checks", async () => {
    const state = makeState({ worktrees: [MAIN, row({ kept: true, status: "working" })] });
    const services = makeServices();
    await openDialog(state, "remove", services);
    expect(state.dialog.lines).toEqual(expect.arrayContaining(["Marked keep.", "An agent is working here."]));
    expect(await press(state, services, "y")).toBeNull();
    await press(state, services, "f", "y");
    expect(services.calls.act[0].options).toEqual({ keepBranch: false, force: false });
  });

  test("treats an unreadable worktree as needing force", async () => {
    const state = makeState({ worktrees: [MAIN, row({ clean: null })] });
    const services = makeServices({ exec: async () => ({ code: 128, stdout: "", stderr: "not a git repository" }) });
    await openDialog(state, "remove", services);
    expect(state.dialog.lines).toContain("Could not check for uncommitted changes.");
    expect(state.dialog.footer).toStartWith("f force");
  });

  test("ignores f on a clean worktree and cancels on any other key or paste-free input", async () => {
    const state = makeState();
    const services = makeServices();
    await openDialog(state, "remove", services);
    await press(state, services, "f");
    expect(state.dialog.footer).toStartWith("y remove");
    expect(await dialogEvent(state, paste("y"), services)).toBeNull();
    expect(state.dialog).not.toBeNull();
    expect(await press(state, services, "Esc")).toBeNull();
    expect(state.dialog).toBeNull();
    expect(services.calls.act).toEqual([]);
  });

  test("refuses the main worktree", async () => {
    const state = makeState({ index: 0 });
    await openDialog(state, "remove", makeServices());
    expect(state.dialog).toBeNull();
    expect(state.message).toContain("primary checkout");
  });

  test("removes the worktree an agent row runs in", async () => {
    const worktree = row({ merged: "merged" });
    const agent = row({ id: "a-1", status: "done", session: "s:1" });
    const state = makeState({ tab: "agents", worktrees: [MAIN, worktree], rows: [agent], index: 0 });
    const services = makeServices();
    await openDialog(state, "remove", services);
    await press(state, services, "y");
    expect(services.calls.act[0].target).toBe(worktree);
  });

  test("reports a failed removal and blocks a second removal while one runs", async () => {
    const state = makeState();
    let release;
    const services = makeServices({ act: () => new Promise((_, reject) => { release = reject; }) });
    await openDialog(state, "remove", services);
    const running = press(state, services, "y");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await openDialog(state, "remove", services);
    expect(state.dialog).toBeNull();
    expect(state.message).toBe("Already removing 'feat-a'.");
    release(new Error("worktree is locked"));
    expect(await running).toEqual({ type: "refresh" });
    expect(state.message).toBe("Failed to remove 'feat-a': worktree is locked");
    await openDialog(state, "remove", services);
    expect(state.dialog).not.toBeNull();
  });
});

describe("sweep", () => {
  const merged = row({ id: "w-merged", handle: "merged-pr", merged: "unmerged", pr: { number: 1, state: "MERGED" } });
  const closed = row({ id: "w-closed", handle: "closed-pr", pr: { number: 2, state: "CLOSED" } });
  const gone = row({ id: "w-gone", handle: "gone", git: { gone: true }, pr: { number: 3, state: "OPEN" } });
  const local = row({ id: "w-local", handle: "local", merged: "merged", stale: true });
  const fresh = row({ id: "w-fresh", handle: "fresh", merged: "merged", stale: false });
  const dirty = row({ id: "w-dirty", handle: "dirty", clean: false, pr: { number: 4, state: "MERGED" } });
  const unknown = row({ id: "w-unknown", handle: "unknown", clean: null, git: { gone: true } });
  const busy = row({ id: "w-busy", handle: "busy", status: "working", pr: { number: 5, state: "MERGED" } });

  async function open(worktrees, overrides = {}, options = {}) {
    const state = makeState({ worktrees: [MAIN, ...worktrees], index: 0, ...overrides });
    const services = makeServices(options);
    await openDialog(state, "sweep", services);
    return { state, services };
  }

  test("lists merged, closed, gone and locally merged worktrees with their reasons", async () => {
    const { state } = await open([merged, closed, gone, local, fresh, dirty, unknown, busy]);
    expect(state.dialog).toMatchObject({ kind: "sweep", title: "Sweep", lines: [], index: 0 });
    expect(state.dialog.items).toEqual([
      "[x] merged-pr (PR merged)",
      "[ ] closed-pr (PR closed, keep branch)",
      "[ ] gone (upstream gone, keep branch)",
      "[x] local (merged locally)",
      "[ ] fresh (merged locally)",
      "[ ] dirty (PR merged, dirty)",
      "[ ] unknown (upstream gone, state unknown)",
      "[ ] busy (PR merged, agent working)",
    ]);
    expect(state.dialog.footer).toBe("Space toggle  Enter remove (2)  Esc cancel");
  });

  test("never offers the main, kept, foreign, unmerged, open-PR or current worktree", async () => {
    const { state } = await open([
      row({ id: "1", kept: true, pr: { state: "MERGED" } }),
      row({ id: "2", record: "foreign", pr: { state: "MERGED" } }),
      row({ id: "3", merged: "unmerged" }),
      row({ id: "4", merged: "merged", pr: { state: "OPEN" } }),
      row({ id: "5", path: "/here", pr: { state: "MERGED" } }),
      row({ id: "6", main: true, merged: "merged" }),
    ], {}, { cwd: "/here/src" });
    expect(state.dialog.items).toEqual([]);
    expect(state.dialog.lines).toEqual(["No merged or gone worktrees found."]);
  });

  test("keeps to the chosen project and names projects and hosts when several are swept", async () => {
    const other = row({ id: "o", project: "other", handle: "x", host: "box", pr: { state: "MERGED" } });
    const all = await open([merged, other]);
    expect(all.state.dialog.items).toEqual(["[x] lane/merged-pr (PR merged)", "[x] other/x @box (PR merged)"]);
    const scoped = await open([merged, other], { project: "other" });
    expect(scoped.state.dialog.items).toEqual(["[x] x @box (PR merged)"]);
  });

  test("toggles with Space, but not a dirty worktree", async () => {
    const { state, services } = await open([merged, dirty]);
    await press(state, services, " ");
    expect(state.dialog.items[0]).toBe("[ ] merged-pr (PR merged)");
    await press(state, services, "j", " ");
    expect(state.dialog.index).toBe(1);
    expect(state.dialog.items[1]).toBe("[ ] dirty (PR merged, dirty)");
    await press(state, services, "Down", "k", "Up", " ");
    expect(state.dialog.items[0]).toBe("[x] merged-pr (PR merged)");
  });

  test("removes the ticked worktrees in order without force and reports failures", async () => {
    const { state, services } = await open([merged, closed, gone, dirty], {}, {
      act(_action, target) {
        if (target.id === "w-closed") throw new Error("locked");
      },
    });
    await press(state, services, "Down", " ");
    expect(await press(state, services, "Enter")).toEqual({ type: "refresh" });
    expect(services.calls.act.map(({ action, target, options }) => [action, target.id, options])).toEqual([
      ["remove", "w-merged", { keepBranch: false, force: false }],
      ["remove", "w-closed", { keepBranch: true, force: false }],
    ]);
    expect(services.calls.progress).toEqual(["Removing 'merged-pr'...", "Removing 'closed-pr'..."]);
    expect(state.dialog).toBeNull();
    expect(state.message).toBe("Sweep removed 1, failed 1 of 2 worktrees");
  });

  test("shows progress while removing and ignores keys except Ctrl+c", async () => {
    let release;
    const { state, services } = await open([merged, closed], {}, {
      act: () => new Promise((resolve) => { release = resolve; }),
    });
    await press(state, services, "Down", " ");
    const running = press(state, services, "Enter");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.dialog).toMatchObject({ lines: ["Removing worktrees...", "merged-pr (1/2)"], items: [] });
    expect(await press(state, services, "Esc")).toBeNull();
    expect(state.dialog).not.toBeNull();
    expect(await press(state, services, "Ctrl+c")).toEqual({ type: "quit" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.dialog.lines[1]).toBe("closed-pr (2/2)");
    release();
    expect(await running).toEqual({ type: "refresh" });
    expect(state.message).toBe("Sweep complete");
  });

  test("cancels on any other key and removes nothing when nothing is ticked", async () => {
    const first = await open([merged]);
    expect(await press(first.state, first.services, "x")).toBeNull();
    expect(first.state.dialog).toBeNull();

    const second = await open([merged]);
    expect(await press(second.state, second.services, " ", "Enter")).toBeNull();
    expect(second.state.dialog).toBeNull();
    expect(second.services.calls.act).toEqual([]);
  });
});

describe("project picker", () => {
  const worktrees = [MAIN, row({ id: "z", project: "zebra" }), row({ id: "a", project: "apple" })];

  test("lists every project, marks the current one and starts on it", async () => {
    const state = makeState({ worktrees, project: "lane" });
    state.snapshot.agents = [row({ id: "agent", project: "agents-only" })];
    await openDialog(state, "project", makeServices());
    expect(state.dialog).toMatchObject({ kind: "project", title: "Switch Project", query: "", index: 3 });
    expect(state.dialog.items).toEqual(["All projects", "agents-only", "apple", "lane (current)", "zebra"]);
  });

  test("filters by substring and switches to the chosen project", async () => {
    const state = makeState({ worktrees });
    const services = makeServices();
    await openDialog(state, "project", services);
    await type(state, services, "EB");
    expect(state.dialog.items).toEqual(["zebra"]);
    expect(await press(state, services, "Enter")).toEqual({ type: "updateRows" });
    expect(state.project).toBe("zebra");
    expect(state.dialog).toBeNull();
  });

  test("goes back to all projects", async () => {
    const state = makeState({ worktrees, project: "zebra" });
    const services = makeServices();
    await openDialog(state, "project", services);
    await press(state, services, "Up", "Up", "Up", "Up");
    expect(await press(state, services, "Enter")).toEqual({ type: "updateRows" });
    expect(state.project).toBeNull();
  });

  test("keeps the project on Esc and shows when nothing matches", async () => {
    const state = makeState({ worktrees, project: "apple" });
    const services = makeServices();
    await openDialog(state, "project", services);
    await type(state, services, "nope");
    expect(state.dialog.lines).toEqual(["No matching projects."]);
    expect(await press(state, services, "Enter")).toBeNull();
    await press(state, services, "Esc");
    expect(state.dialog).toBeNull();
    expect(state.project).toBe("apple");
  });
});

describe("base picker", () => {
  test("lists the repository's branches with the current base first", async () => {
    const state = makeState({ baseByProject: { lane: "fix/login" } });
    const services = makeServices();
    await openDialog(state, "base", services);
    expect(state.dialog).toMatchObject({ kind: "base", title: "Set Base Branch", lines: ["Base for lane"], index: 0 });
    expect(state.dialog.items).toEqual(["fix/login (current)", "feat-a", "feat-b", "main"]);
    expect(services.calls.exec[0]).toEqual([
      "git", "--no-optional-locks", "-C", "/repo__worktrees/feat-a", "for-each-ref", "--format=%(refname:short)", "refs/heads",
    ]);
  });

  test("sets the project's base and asks for a refresh", async () => {
    const state = makeState({ baseByProject: { other: "dev" } });
    const services = makeServices();
    await openDialog(state, "base", services);
    expect(state.dialog.items[0]).toBe("main (current)");
    await type(state, services, "feat");
    await press(state, services, "Down");
    expect(await press(state, services, "Enter")).toEqual({ type: "refresh" });
    expect(state.baseByProject).toEqual({ other: "dev", lane: "feat-b" });
    expect(state.message).toBe("Base for 'lane' set to 'feat-b'");
    expect(state.dialog).toBeNull();
  });

  test("asks the row's host for its branches", async () => {
    const state = makeState({ worktrees: [row({ host: "box", mux: "tmux" })] });
    const services = makeServices();
    await openDialog(state, "base", services);
    expect(services.calls.ioFor).toEqual([["box", "tmux"]]);
    expect(state.dialog.items).toContain("feat-b");
  });

  test("says so when git cannot list branches", async () => {
    const state = makeState();
    await openDialog(state, "base", makeServices({ exec: async () => ({ code: 128, stdout: "", stderr: "boom" }) }));
    expect(state.dialog).toBeNull();
    expect(state.message).toBe("Failed to list branches.");
  });

  test("hides branch names that carry terminal controls", async () => {
    const state = makeState();
    await openDialog(state, "base", makeServices({ branches: ["main", "evil\u001b[2J"] }));
    expect(state.dialog.items).toEqual(["main (current)"]);
  });
});

describe("add picker", () => {
  async function open(options = {}, overrides = {}) {
    const state = makeState(overrides);
    const services = makeServices(options);
    await openDialog(state, "add", services);
    return { state, services };
  }

  test("lists free branches first and bases new branches on the main worktree's branch", async () => {
    const { state, services } = await open();
    expect(state.dialog).toMatchObject({
      kind: "add",
      title: "Add Worktree",
      query: "",
      index: 0,
      lines: ["Base: main", "Worktree for existing branch 'feat-b'"],
      footer: "Enter select  ^b base  ^p PRs  Esc cancel",
    });
    expect(state.dialog.items).toEqual(["feat-b", "fix/login", "feat-a (in use)", "main (in use)"]);
    expect(services.calls.exec[0].slice(0, 4)).toEqual(["git", "--no-optional-locks", "-C", "/repo"]);
  });

  test("checks out an existing branch without a base", async () => {
    const { state, services } = await open();
    await press(state, services, "Down");
    expect(await press(state, services, "Enter")).toEqual({ type: "refresh" });
    expect(services.calls.act).toEqual([{ action: "add", target: MAIN, options: { branch: "fix/login" } }]);
    expect(services.calls.progress).toEqual(["Creating worktree 'fix/login'..."]);
    expect(state.message).toBe("Created worktree 'fix/login'");
    expect(state.dialog).toBeNull();
  });

  test("cannot move onto or choose a branch that already has a worktree", async () => {
    const { state, services } = await open();
    await press(state, services, "Down", "Down", "Down");
    expect(state.dialog.index).toBe(1);
    await dialogEvent(state, { type: "item", index: 2 }, services);
    expect(state.dialog).not.toBeNull();
    expect(state.message).toBe("Branch 'feat-a' already has a worktree.");
    expect(services.calls.act).toEqual([]);
  });

  test("offers to create the typed name from the base", async () => {
    const { state, services } = await open({}, { baseByProject: { lane: "develop" } });
    await type(state, services, "fe/new");
    expect(state.dialog.items).toEqual(['+ Create "fe/new"']);
    expect(state.dialog.lines).toEqual(["Base: develop", "New branch from develop"]);
    await press(state, services, "Enter");
    expect(services.calls.act[0].options).toEqual({ branch: "fe/new", base: "develop" });
  });

  test("matches branches by scattered characters under the create row", async () => {
    const { state, services } = await open();
    await type(state, services, "fl");
    expect(state.dialog.items).toEqual(['+ Create "fl"', "fix/login"]);
    await press(state, services, "Down");
    expect(state.dialog.lines[1]).toBe("Worktree for existing branch 'fix/login'");
  });

  test("treats a typed number as a pull request", async () => {
    const { state, services } = await open();
    await type(state, services, "#42");
    expect(state.dialog.items[0]).toBe("+ Checkout PR #42");
    expect(state.dialog.lines).toEqual(["Base: main"]);
    await press(state, services, "Enter");
    expect(services.calls.act[0].options).toEqual({ pr: 42 });
    expect(services.calls.progress).toEqual(["Checking out PR #42..."]);
    expect(state.message).toBe("Checked out PR #42");
  });

  test("completes branch names with Tab, cycling through the matches", async () => {
    const { state, services } = await open();
    await type(state, services, "f");
    await press(state, services, "Tab");
    expect(state.dialog).toMatchObject({ query: "feat-b", index: 1 });
    expect(state.dialog.items).toEqual(['+ Create "feat-b"', "feat-b", "fix/login", "feat-a (in use)"]);
    await press(state, services, "Tab");
    expect(state.dialog).toMatchObject({ query: "fix/login", index: 2 });
    await press(state, services, "Tab");
    expect(state.dialog.query).toBe("feat-b");
    await press(state, services, "Enter");
    expect(services.calls.act[0].options).toEqual({ branch: "feat-b" });
  });

  test("starts a fresh completion after more typing", async () => {
    const { state, services } = await open();
    await type(state, services, "f");
    await press(state, services, "Tab", "Ctrl+w");
    expect(state.dialog.query).toBe("feat");
    expect(state.dialog.items).toEqual(['+ Create "feat"', "feat-b", "feat-a (in use)"]);
    await press(state, services, "Ctrl+u");
    expect(state.dialog.items).toHaveLength(4);
  });

  test("edits the base with Ctrl+b, Tab completion and Enter", async () => {
    const { state, services } = await open();
    await type(state, services, "topic");
    await press(state, services, "Ctrl+b");
    expect(state.dialog.lines[0]).toBe("Base: main_");
    await press(state, services, "Ctrl+u");
    await type(state, services, "fea");
    await press(state, services, "Tab", "Tab");
    expect(state.dialog.lines[0]).toBe("Base: feat-b_");
    expect(state.dialog.query).toBe("topic");
    await press(state, services, "Enter");
    expect(state.dialog).not.toBeNull();
    expect(state.dialog.lines).toEqual(["Base: feat-b", "New branch from feat-b"]);
    await press(state, services, "Enter");
    expect(services.calls.act[0].options).toEqual({ branch: "topic", base: "feat-b" });
  });

  test("keeps the old base when the edit is left empty", async () => {
    const { state, services } = await open();
    await press(state, services, "Ctrl+b", "Ctrl+u", "Ctrl+b");
    expect(state.dialog.lines[0]).toBe("Base: main");
  });

  test("lists open pull requests on Ctrl+p and checks one out", async () => {
    const prs = [
      pr(7, "Add dashboard"),
      pr(8, "Fix login\u001b[2J", { isDraft: true }),
      pr(9, "Old work", { state: "MERGED" }),
    ];
    const { state, services } = await open({ prs });
    await press(state, services, "Ctrl+p");
    expect(state.dialog).toMatchObject({
      title: "Checkout PR",
      lines: [],
      items: ["#7 Add dashboard", "#8 Fix login [2J [draft]"],
      footer: "Enter checkout  ^p branches  Esc cancel",
    });
    expect(services.calls.progress).toEqual(["Loading PRs...", ""]);
    const gh = services.calls.exec.find((argv) => argv[0] === "gh");
    expect(gh.slice(0, 3)).toEqual(["gh", "pr", "list"]);
    await type(state, services, "login");
    expect(state.dialog.items).toEqual(["#8 Fix login [2J [draft]"]);
    expect(await press(state, services, "Enter")).toEqual({ type: "refresh" });
    expect(services.calls.act[0]).toMatchObject({ action: "add", target: MAIN, options: { pr: 8 } });
  });

  test("returns to branches on a second Ctrl+p and loads pull requests once", async () => {
    const { state, services } = await open({ prs: [pr(7, "Add dashboard")] });
    await press(state, services, "Ctrl+p", "Ctrl+p");
    expect(state.dialog.title).toBe("Add Worktree");
    await press(state, services, "Ctrl+b");
    expect(state.dialog.lines[0]).toBe("Base: main_");
    await press(state, services, "Esc", "Ctrl+p", "Tab", "Ctrl+b");
    expect(state.dialog.title).toBe("Checkout PR");
    expect(services.calls.exec.filter((argv) => argv[0] === "gh")).toHaveLength(1);
  });

  test("shows why pull requests could not load and says when there are none", async () => {
    const failing = await open({
      exec: async (argv) => argv[0] === "gh"
        ? { code: 1, stdout: "", stderr: "HTTP 500" }
        : { code: 0, stdout: "main\n", stderr: "" },
    });
    await press(failing.state, failing.services, "Ctrl+p");
    expect(failing.state.dialog.lines).toEqual(["gh pr list failed: HTTP 500"]);
    expect(failing.state.dialog.items).toEqual([]);
    expect(await press(failing.state, failing.services, "Enter")).toBeNull();

    const empty = await open({ prs: [] });
    await press(empty.state, empty.services, "Ctrl+p");
    expect(empty.state.dialog.lines).toEqual(["No open PRs."]);
    await type(empty.state, empty.services, "x");
    expect(empty.state.dialog.lines).toEqual(["No matching PRs."]);
  });

  test("shows loading while gh runs and drops the answer if the dialog closed", async () => {
    let answer;
    const { state, services } = await open({
      exec: (argv) => argv[0] === "gh"
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve({ code: 0, stdout: "main\n", stderr: "" }),
    });
    const dialog = state.dialog;
    const loading = press(state, services, "Ctrl+p");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dialog.lines).toEqual(["Loading PRs..."]);
    await press(state, services, "Esc");
    expect(state.dialog).toBeNull();
    answer({ code: 0, stdout: JSON.stringify([pr(7, "Late")]), stderr: "" });
    await loading;
    expect(state.dialog).toBeNull();
    expect(dialog.prs).toBe("loading");
  });

  test("reports a failed creation", async () => {
    const { state, services } = await open({
      act() {
        throw new Error("branch name is invalid");
      },
    });
    await type(state, services, "bad name");
    expect(await press(state, services, "Enter")).toEqual({ type: "refresh" });
    expect(state.message).toBe("Failed to create worktree: branch name is invalid");
  });

  test("pastes a branch name into the query", async () => {
    const { state, services } = await open();
    await dialogEvent(state, paste("feature/pasted\n"), services);
    expect(state.dialog.query).toBe("feature/pasted");
    expect(state.dialog.items[0]).toBe('+ Create "feature/pasted"');
  });

  test("needs a project to add to, and working git", async () => {
    const none = await open({}, { worktrees: [], rows: [], index: 0 });
    expect(none.state.dialog).toBeNull();
    expect(none.state.message).toBe("No project context available.");

    const broken = await open({ exec: async () => ({ code: 128, stdout: "", stderr: "boom" }) });
    expect(broken.state.dialog).toBeNull();
    expect(broken.state.message).toBe("Failed to list branches.");
  });
});

describe("mouse", () => {
  test("turns the wheel into cursor movement in lists", async () => {
    const state = makeState({ tab: "agents" });
    const services = makeServices();
    await openDialog(state, "palette", services);
    await dialogEvent(state, { type: "mouse", x: 0, y: 0, button: "down" }, services);
    await dialogEvent(state, { type: "mouse", x: 0, y: 0, button: "down" }, services);
    await dialogEvent(state, { type: "mouse", x: 0, y: 0, button: "up" }, services);
    expect(state.dialog.index).toBe(1);
    await dialogEvent(state, { type: "mouse", x: 0, y: 0, button: "left" }, services);
    expect(state.dialog.index).toBe(1);
  });

  test("runs the clicked item in a list", async () => {
    const state = makeState({ tab: "agents" });
    const services = makeServices();
    await openDialog(state, "palette", services);
    expect(await dialogEvent(state, { type: "item", index: 3 }, services)).toEqual({ type: "key", key: "Tab" });
    expect(state.dialog).toBeNull();
  });

  test("honours a cursor the runtime moved before Enter", async () => {
    const state = makeState({ tab: "agents" });
    const services = makeServices();
    await openDialog(state, "palette", services);
    state.dialog.index = 1;
    expect(await press(state, services, "Enter")).toEqual({ type: "key", key: "q" });
  });

  test("ticks the clicked sweep candidate instead of removing anything", async () => {
    const candidate = row({ id: "w-merged", handle: "merged-pr", pr: { state: "MERGED" } });
    const state = makeState({ worktrees: [MAIN, candidate, row({ id: "w2", handle: "two", pr: { state: "CLOSED" } })] });
    const services = makeServices();
    await openDialog(state, "sweep", services);
    expect(await dialogEvent(state, { type: "item", index: 1 }, services)).toBeNull();
    expect(state.dialog.items).toEqual(["[x] merged-pr (PR merged)", "[x] two (PR closed, keep branch)"]);
    expect(services.calls.act).toEqual([]);
  });

  test("leaves confirmations alone", async () => {
    const state = makeState();
    const services = makeServices();
    await openDialog(state, "remove", services);
    for (const event of [{ type: "mouse", x: 1, y: 1, button: "down" }, { type: "item", index: 0 }]) {
      expect(await dialogEvent(state, event, services)).toBeNull();
    }
    expect(state.dialog).not.toBeNull();
    expect(services.calls.act).toEqual([]);
  });
});

describe("dialog routing", () => {
  test("rejects an unknown kind and ignores events with no dialog open", async () => {
    const state = makeState();
    const services = makeServices();
    await expect(openDialog(state, "constructor", services)).rejects.toThrow('unknown dialog kind "constructor"');
    expect(await press(state, services, "Enter")).toBeNull();
  });

  test("closes any dialog on Ctrl+c without acting", async () => {
    for (const kind of ["help", "palette", "remove", "sweep", "add", "base", "project", "kill"]) {
      const state = makeState();
      const services = makeServices();
      await openDialog(state, kind, services);
      expect(state.dialog?.kind).toBe(kind);
      expect(await press(state, services, "Ctrl+c")).toBeNull();
      expect(state.dialog).toBeNull();
      expect(services.calls.act).toEqual([]);
    }
  });
});

describe("with a real repository", () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function repository() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lane-dialogs-")));
    dirs.push(root);
    const repo = join(root, "repo");
    const worktree = join(root, "feat-a");
    const git = (...args) => execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    git("init", "--quiet", "--initial-branch=main", repo);
    git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "init");
    git("-C", repo, "branch", "spare");
    git("-C", repo, "worktree", "add", "--quiet", "-b", "feat-a", worktree);
    const context = defaultContext({ cwd: root, stdout: { write() {} }, stderr: { write() {} } });
    const worktrees = [
      row({ id: "main", handle: null, path: repo, branch: "main", main: true }),
      row({ id: "feat", path: worktree, merged: "merged" }),
    ];
    const calls = [];
    const services = {
      context,
      commands: () => COMMANDS,
      act: async (...args) => void calls.push(args),
      progress() {},
    };
    return { worktree, state: makeState({ worktrees }), services, calls };
  }

  test("finds uncommitted changes before a removal", async () => {
    const { worktree, state, services, calls } = await repository();
    await openDialog(state, "remove", services);
    expect(state.dialog.footer).toStartWith("y remove");
    await press(state, services, "n");

    await writeFile(join(worktree, "note.txt"), "wip\n");
    await openDialog(state, "remove", services);
    expect(state.dialog.lines).toContain("Has uncommitted changes.");
    await press(state, services, "y");
    expect(calls).toEqual([]);
    await press(state, services, "f", "y");
    expect(calls).toEqual([["remove", state.rows[1], { keepBranch: false, force: true }]]);
  });

  test("lists real branches for the add and base pickers", async () => {
    const { state, services } = await repository();
    await openDialog(state, "add", services);
    expect(state.dialog.items).toEqual(["spare", "feat-a (in use)", "main (in use)"]);
    await press(state, services, "Esc");
    await openDialog(state, "base", services);
    expect(state.dialog.items).toEqual(["main (current)", "feat-a", "spare"]);
  });
});
