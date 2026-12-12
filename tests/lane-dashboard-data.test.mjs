import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardTerminal } from "./dashboard-terminal.mjs";
import { main } from "../scripts/lib/cli.mjs";
import { dispatch } from "../scripts/lib/commands/dashboard.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { refresh, refreshWith } from "../scripts/lib/dashboard/data.mjs";
import { openDialog } from "../scripts/lib/dashboard/dialogs.mjs";
import { loadDiff } from "../scripts/lib/dashboard/diff.mjs";
import { decodeRef, encodeRef } from "../scripts/lib/drivers/rex.mjs";
import { writeLane } from "../scripts/lib/lanes.mjs";

let root, context, output, errors, rex, rexCalls, seenBy;
const date = "2026-06-01T00:00:00Z";
const NOW = "2026-06-03T00:00:00.000Z";
// Rows carry Git-style paths, which differ from the native ones only on Windows.
const gitPath = path => path.replaceAll("\\", "/");

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane dashboard data ")));
  output = errors = "";
  rex = null;
  rexCalls = [];
  seenBy = new Map();
  context = defaultContext({
    cwd: root,
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now: () => new Date(NOW),
    stdout: { write(text) { output += text; } },
    stderr: { write(text) { errors += text; } },
    driverFor: async () => ({
      alive: async session => seenBy.has(session),
      status: async session => seenBy.get(session) ?? null,
    }),
  });
  delete context.env.TMUX;
  delete context.env.TMUX_PANE;
  delete context.env.REX_BLOCK;
  delete context.env.REX_BIN_DIR;
  delete context.env.HERDR_WORKSPACE_ID;
  // Rex is a fake: no test reaches a real server.
  const exec = context.local.exec;
  context.local = {
    ...context.local,
    async exec(argv, opts) {
      if (argv[0] === "gh") return { code: 1, stdout: "", stderr: "offline" };
      if (argv[0] !== "rex") return exec(argv, opts);
      const remote = argv[2] === "-S";
      const args = argv.slice(remote ? 4 : 2);
      rexCalls.push(args.join(" "));
      try {
        if (!rex) throw new Error("no Rex server");
        return { code: 0, stdout: JSON.stringify(rex(args, remote ? argv[3] : null)), stderr: "" };
      } catch (err) {
        return { code: 1, stdout: "", stderr: err.message };
      }
    },
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: {
      ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_CONFIG_GLOBAL: join(root, "empty"), GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

async function repo(name, project = "org/app") {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", `https://example.invalid/${project}.git`);
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  return dir;
}

function tree(repo, branch) {
  const dir = join(root, branch);
  git(repo, "worktree", "add", "-q", "-b", branch, dir);
  return dir;
}

async function lane(dir, fields = {}) {
  const value = {
    worktree: dir, branch: git(dir, "branch", "--show-current"), project: "org/app",
    host: "local", handle: "same", mux: "rex", session: null, ...fields,
  };
  await writeLane(context.local, value);
  return value;
}

async function pointer(name, value) {
  const dir = join(context.dirs.state, "pointers");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name + ".json"), JSON.stringify(value));
}

function ref(sessionId, windowId, blockId, host = null) {
  return encodeRef({ v: 1, kind: "window", host, sessionId, windowId, blockId, blockIds: [blockId] });
}

function seen(state, title, secondsAgo = 60) {
  const changedAt = new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();
  return { state, changedAt, activeAt: changedAt, now: NOW, title, app: "claude.exe" };
}

/** One fake Rex server: `sessions` is `{ id: { windowId: { blockId: block } } }`, `labels` names ids. */
function rexServer(sessions, current = null, labels = {}) {
  const blocks = new Map(Object.values(sessions).flatMap(windows => Object.values(windows)).flatMap(Object.entries));
  return args => {
    const [verb, noun] = args;
    if (verb === "whoami") return { session_id: current };
    if (verb === "ls") return { sessions: Object.keys(sessions).map(session_id => ({ session_id, label: labels[session_id] })) };
    if (verb === "session" && noun === "inspect") {
      return {
        label: labels[args[2]],
        windows: Object.entries(sessions[args[2]]).map(([window_id, inside]) => ({
          window_id,
          label: labels[window_id],
          layers: [{ blocks: Object.keys(inside).map(block_id => ({ block_id, creator_name: "com.superlogical.terminal" })) }],
        })),
      };
    }
    const block = blocks.get(args[5]);
    if (args[6] === "process") return { last_exit: null, foreground: { pid: 7, name: block.program, cwd: block.cwd } };
    if (args[6] === "title") return { title: block.title ?? "" };
    return { records: block.state ? [{ state: block.state, app: block.app, updated_at: "2026-06-02T23:58:00.000Z" }] : [] };
  };
}

function load(mux, onSnapshot = null, services = { enrich: null }) {
  return refreshWith(context, mux, onSnapshot, {}, services);
}

test("uses a configured profile for a wrapper, but prefers the live CLI on each pane", async () => {
  const app = await repo("app");
  const primary = ref("s", "w1", "p1");
  const extra = ref("s", "w2", "p2");
  await lane(tree(app, "wrapper"), { session: primary, extraWindows: [extra], agent: "custom" });
  const config = await context.config();
  context.config = async () => ({ ...config, agents: { custom: { command: "launcher", type: "codex" } } });
  seenBy.set(primary, { ...seen("working", "Primary"), app: "node" });
  seenBy.set(extra, seen("working", "Another agent"));
  context.cwd = app;
  const { agents } = await load();
  expect(agents.map(row => row.kind)).toEqual(["codex", "claude"]);
});

test("lists every worktree and one agent row for each window of a lane", async () => {
  const app = await repo("app");
  const one = tree(app, "one");
  tree(app, "bare-worktree");
  const primary = ref("s1", "w1", "b1");
  const extra = ref("s1", "w2", "b2");
  const record = await lane(one, {
    handle: "one", session: primary, extraWindows: [extra], agent: "claude-yolo", base: "main", launch: null,
  });
  seenBy.set(primary, seen("working", "Fix \x1b[31mlogin\x1b[0m\x07 bug"));
  seenBy.set(extra, seen("blocked", "Review", 5));
  context.cwd = app;

  const snapshot = await load();

  expect(snapshot.warnings).toEqual([]);
  expect(errors).toBe("");
  expect(snapshot.worktrees.map(row => row.branch)).toEqual(["main", "bare-worktree", "one"]);
  expect(snapshot.worktrees.map(row => row.order)).toEqual([0, 1, 2]);
  const worktree = snapshot.worktrees[2];
  expect(worktree).toMatchObject({
    id: `w:local:${gitPath(one)}`, host: "local", project: "org/app", handle: "one", path: gitPath(one), record: "lane",
    mux: "rex", session: primary, cwd: gitPath(one), status: "working", title: "Fix login bug", elapsed: 60,
    kind: "claude", base: "main", git: null, pr: null, current: false,
  });
  expect(worktree.lane).toEqual(record);
  expect(snapshot.worktrees[1]).toMatchObject({ lane: null, mux: null, session: null, title: "", elapsed: null, kind: null });

  expect(snapshot.agents).toHaveLength(2);
  expect(snapshot.agents[0]).toMatchObject({
    id: "a:local:b1", session: primary, status: "working", title: "Fix login bug", elapsed: 60, kind: "claude",
    window: true, path: gitPath(one), branch: "one", handle: "one", mux: "rex", cwd: gitPath(one), base: "main",
  });
  expect(snapshot.agents[1]).toMatchObject({ id: "a:local:b2", session: extra, status: "waiting", title: "Review", elapsed: 5 });
  expect(snapshot.agents.every(row => row.lane.handle === "one")).toBe(true);

  const again = await load();
  expect([...again.worktrees, ...again.agents].map(row => row.id))
    .toEqual([...snapshot.worktrees, ...snapshot.agents].map(row => row.id));
}, 30000);

test("finds Rex agents that no lane started and ties each to its worktree", async () => {
  const app = await repo("app");
  const loose = tree(app, "loose");
  await mkdir(join(loose, "sub"));
  const managed = tree(app, "managed");
  const other = await repo("elsewhere", "org/other");
  const notes = join(root, "notes");
  await mkdir(notes);
  const own = encodeRef({ v: 1, kind: "window", host: null, sessionId: "s9", windowId: "w9", blockId: "b9", blockIds: ["b9"] });
  await lane(managed, { handle: "managed", session: own });
  seenBy.set(own, seen("working", "Lane work"));
  rex = rexServer({
    s1: {
      w1: {
        b1: { program: "claude.exe", cwd: join(loose, "sub"), state: "working", app: "claude-code", title: "Explore" },
        b2: { program: "zsh", cwd: loose },
      },
      w2: {
        b3: { program: "codex", cwd: other },
        b4: { program: "vim", cwd: loose },
      },
    },
    s9: {
      w9: {
        b9: { program: "claude", cwd: managed, state: "working" },
        b10: { program: "claude", cwd: managed, state: "blocked", app: "claude-code", title: "Second pane" },
      },
      w3: { b5: { program: "pi", cwd: notes, state: "done", app: "pi" } },
    },
  }, "s1");
  context.env.REX_BLOCK = "b2";
  context.cwd = app;
  const emitted = [];

  const snapshot = await load(undefined, shown => emitted.push(shown));

  expect(snapshot.warnings).toEqual([]);
  expect(snapshot.agents.map(row => row.id)).toEqual(["a:local:b1", "a:local:b3", "a:local:b10", "a:local:b9", "a:local:b5"]);
  expect(snapshot.agents.map(row => row.order)).toEqual([0, 1, 2, 3, 4]);
  const [explore, codex, second, laneAgent, pi] = snapshot.agents;
  expect(explore).toMatchObject({
    lane: null, handle: null, mux: "rex", project: "org/app", branch: "loose", path: gitPath(loose), status: "working",
    elapsed: 120, kind: "claude", title: "Explore", current: true, window: true, stale: false, cwd: gitPath(loose),
  });
  expect(decodeRef(explore.session)).toMatchObject({ kind: "pane", host: null, sessionId: "s1", windowId: "w1", blockId: "b1" });
  expect(codex).toMatchObject({ lane: null, project: "org/other", branch: "main", path: gitPath(other), status: "-", kind: "codex", current: true });
  expect(second).toMatchObject({ handle: "managed", status: "waiting", title: "Second pane", current: false });
  expect(second.lane.handle).toBe("managed");
  expect(laneAgent).toMatchObject({ handle: "managed", session: own, title: "Lane work" });
  expect(pi).toMatchObject({
    lane: null, project: "notes", path: gitPath(notes), branch: null, record: "untracked", status: "done", kind: "pi", cwd: gitPath(notes),
  });
  // The lane's own pane is read through its driver, never a second time through Rex.
  expect(rexCalls.filter(call => call.includes("-b b9 "))).toEqual([]);

  const worktrees = Object.fromEntries(snapshot.worktrees.map(row => [`${row.project} ${row.branch}`, row]));
  expect(Object.keys(worktrees).sort()).toEqual(["org/app loose", "org/app main", "org/app managed", "org/other main"]);
  expect(worktrees["org/app loose"]).toMatchObject({
    lane: null, mux: "rex", session: explore.session, status: "working", title: "Explore", window: true, stale: false,
  });
  expect(worktrees["org/app managed"]).toMatchObject({ session: own, status: "working", current: false });

  // The first refresh paints worktrees before Rex answers. A later one never drops a row on the way.
  expect(emitted[0].agents.map(row => row.id)).toEqual(["a:local:b9"]);
  const later = [];
  const again = await load(undefined, shown => later.push(shown));
  expect(later.length).toBeGreaterThan(0);
  for (const shown of [...later, again]) {
    expect(shown.agents.map(row => row.id)).toEqual(snapshot.agents.map(row => row.id));
    expect(shown.worktrees.map(row => row.id)).toEqual(snapshot.worktrees.map(row => row.id));
  }
}, 30000);

test("names each agent's Rex session and tab from its own host, and follows renames", async () => {
  const app = await repo("app");
  const one = tree(app, "one");
  const projects = join(root, "projects");
  const far = await repo("projects/far", "org/far");
  const farTree = tree(far, "far-topic");
  const primary = ref("s1", "w1", "b1");
  const extra = ref("s1", "w2", "b2");
  const farPrimary = ref("s1", "w1", "b1", "box-rex");
  // Made while the host had another Rex name, so this host's listing says nothing about it.
  const stale = ref("s1", "w2", "b7", "old-rex");
  await lane(one, { handle: "one", session: primary, extraWindows: [extra] });
  await lane(farTree, { host: "box", project: "org/far", handle: "far-topic", session: farPrimary, extraWindows: [stale] });
  await pointer("far", { handle: "far-topic", project: "org/far", host: "box", mux: "rex", worktree: farTree });
  for (const session of [primary, extra, farPrimary, stale]) seenBy.set(session, seen("working", "Work"));
  const hosts = { box: { projects, os: "linux", rex: "box-rex" } };
  context.config = async () => ({ hosts });
  context.ioFor = async () => ({ os: "linux", exec: (argv, opts) => context.local.exec(argv, opts) });
  const labels = { s1: "lane work", w1: "editor", w2: "review", s2: "", w3: null };
  const farLabels = { s1: "far away", w1: "far editor", w2: "far \x1b[31mside\x1b[0m\x07" };
  const servers = {
    local: rexServer({
      s1: { w1: { b1: {}, b3: { program: "claude", cwd: app } }, w2: { b2: {} } },
      s2: { w3: { b4: { program: "codex", cwd: app } } },
    }, null, labels),
    "box-rex": rexServer({
      s1: { w1: { b1: {} }, w2: { b7: { program: "zsh" }, b9: { program: "codex", cwd: far } } },
    }, null, farLabels),
  };
  rex = (args, host) => servers[host ?? "local"](args);
  context.cwd = app;
  const names = snapshot => Object.fromEntries(snapshot.agents.map(row => [row.id, [row.sessionName, row.tabName]]));

  const snapshot = await load();

  expect(snapshot.warnings).toEqual([]);
  expect(names(snapshot)).toEqual({
    "a:local:b1": ["lane work", "editor"],
    "a:local:b2": ["lane work", "review"],
    "a:local:b3": ["lane work", "editor"],
    "a:local:b4": [undefined, undefined],
    "a:box:b1": ["far away", "far editor"],
    "a:box:b7": [undefined, undefined],
    "a:box:b9": ["far away", "far side"],
  });
  const unnamed = snapshot.agents.find(row => row.id === "a:local:b4");
  expect(unnamed).not.toHaveProperty("sessionName");
  expect(unnamed).not.toHaveProperty("tabName");
  expect(snapshot.agents.find(row => row.id === "a:local:b1").session).toBe(primary);
  expect(snapshot.worktrees.filter(row => "sessionName" in row || "tabName" in row)).toEqual([]);

  labels.s1 = "renamed";
  labels.w2 = "second look";
  delete labels.w1;

  expect(names(await load())).toMatchObject({
    "a:local:b1": ["renamed", undefined],
    "a:local:b2": ["renamed", "second look"],
    "a:local:b3": ["renamed", undefined],
    "a:box:b1": ["far away", "far editor"],
  });
}, 30000);

test("carries the session and tab names a driver observes", async () => {
  const app = await repo("app");
  await lane(tree(app, "herd"), { handle: "herd", mux: "herdr", session: "herdr-ref" });
  await lane(tree(app, "tui"), { handle: "tui", mux: "tuios", session: "tuios-ref" });
  await lane(tree(app, "quiet"), { handle: "quiet", mux: "tuios", session: "quiet-ref" });
  seenBy.set("herdr-ref", { ...seen("working", "Work"), sessionName: "space\x07", tabName: "agents" });
  seenBy.set("tuios-ref", { ...seen("working", "Work"), sessionName: "work" });
  seenBy.set("quiet-ref", seen("working", "Work"));
  context.cwd = app;

  const { agents } = await load();

  const rows = Object.fromEntries(agents.map(row => [row.handle, row]));
  expect(rows.herd).toMatchObject({ session: "herdr-ref", sessionName: "space", tabName: "agents" });
  expect(rows.tui).toMatchObject({ session: "tuios-ref", sessionName: "work" });
  expect(rows.tui).not.toHaveProperty("tabName");
  expect(rows.quiet).not.toHaveProperty("sessionName");
  expect(rows.quiet).not.toHaveProperty("tabName");
}, 30000);

test("shows each host as it answers, keeps rows when another fails, and never writes to the terminal", async () => {
  const app = await repo("app");
  const projects = join(root, "projects");
  const far = await repo("projects/far", "org/far");
  const farTree = tree(far, "far-topic");
  const controller = await repo("controller", "org/far");
  await lane(farTree, { host: "slow", project: "org/far", handle: "far-topic" });
  await pointer("far", {
    handle: "far-topic", project: "org/far", host: "slow", mux: "rex", worktree: farTree, controllerRoot: controller,
  });
  const hosts = {
    slow: { projects, os: "linux", tuios: "slow-box" },
    down: { projects, os: "linux", tuios: "down-box" },
  };
  context.config = async () => ({ hosts, cleanup: { min_age_secs: 0 } });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  context.ioFor = async host => ({
    os: "linux",
    async exec(argv, opts) {
      if (host === "down") throw new Error("offline");
      await gate;
      return context.local.exec(argv, opts);
    },
  });
  context.cwd = app;
  let localShown;
  const firstLocal = new Promise(resolve => { localShown = resolve; });
  const emitted = [];

  const pending = load(undefined, shown => {
    emitted.push(shown);
    if (shown.worktrees.some(row => row.host === "local")) localShown(shown);
  });
  const early = await firstLocal;
  expect(early.worktrees.every(row => row.host === "local")).toBe(true);
  expect(early.worktrees.map(row => row.project)).toContain("org/app");
  release();
  const snapshot = await pending;

  expect(snapshot.unreachable).toEqual(["down"]);
  expect(snapshot.warnings).toEqual(["cannot scan 'down' (offline)", "unreachable hosts or drivers: down"]);
  expect(errors).toBe("");
  expect(output).toBe("");
  const remote = snapshot.worktrees.filter(row => row.host === "slow");
  expect(remote.map(row => row.branch)).toEqual(["main", "far-topic"]);
  expect(remote.find(row => row.branch === "far-topic")).toMatchObject({
    id: `w:slow:${gitPath(farTree)}`, handle: "far-topic", cwd: controller, record: "lane",
  });
  expect(remote[0]).toMatchObject({ lane: null, cwd: controller });
  expect(snapshot.worktrees.find(row => row.project === "org/app")).toMatchObject({ host: "local", cwd: gitPath(app) });
  expect(emitted.at(-1).worktrees).toHaveLength(snapshot.worktrees.length);
}, 30000);

test("a remote checkout without a lane keeps the scan connection for diff, even in the first frame", async () => {
  const projects = join(root, "projects");
  const app = await repo("projects/app");
  const file = join(app, "note.txt");
  await writeFile(file, "old\n");
  git(app, "add", ".");
  git(app, "commit", "-qm", "note");
  await writeFile(file, "new\n");
  const hosts = { box: { projects, os: "linux", tuios: "box-tui" } };
  context.config = async () => ({ hosts });
  context.ioFor = async (host, mux) => {
    if (host !== "box" || mux !== "tuios") throw new Error("missing scan connection");
    return context.local;
  };
  const frames = [];
  await load(undefined, snapshot => {
    const row = snapshot.worktrees.find(r => r.host === "box");
    if (row) frames.push(row);
  });
  expect(frames.length).toBeGreaterThan(0);
  for (const row of frames) expect(row).toMatchObject({ mux: "tuios", lane: null, session: null, window: false });
  const diff = await loadDiff(context, frames.at(-1), undefined, "wip");
  expect(diff.files.map(f => f.path)).toEqual(["note.txt"]);
}, 30000);

test("add lists branches and occupancy from the selected remote clone, including its linked rows", async () => {
  const first = await repo("projects/first");
  const second = await repo("projects/second");
  tree(first, "first-only");
  const linked = tree(second, "second-only");
  const hosts = { box: { projects: join(root, "projects"), os: "linux", tuios: "box-tui" } };
  context.config = async () => ({ hosts });
  context.ioFor = async (host, mux) => {
    if (host !== "box" || mux !== "tuios") throw new Error("missing scan connection");
    return context.local;
  };
  const snapshot = await load();
  for (const path of [first, second, linked]) {
    const row = snapshot.worktrees.find(r => r.path === gitPath(path));
    expect(row).toBeDefined();
    const state = { snapshot, rows: [row], index: 0, tab: "worktrees", baseByProject: {} };
    await openDialog(state, "add", { context });
    const expected = ["main", path === first ? "first-only" : "second-only"].sort();
    expect(state.dialog?.anchor.path).toBe(gitPath(path === first ? first : second));
    expect(state.dialog.branches.toSorted()).toEqual(expected);
    expect([...state.dialog.occupied].sort()).toEqual(expected);
  }
}, 30000);

test("Worktrees keys reach the scanned remote checkout without a window or explicit mux", async () => {
  const app = await repo("projects/alpha");
  const note = join(app, "remote.txt");
  await writeFile(note, "old\n");
  git(app, "add", ".");
  git(app, "commit", "-qm", "remote history");
  git(app, "branch", "available-topic");
  await writeFile(note, "new\n");
  const hosts = { box: { projects: join(root, "projects"), os: "linux", rex: "box-rex" } };
  context.config = async () => ({ hosts });
  context.ioFor = async (host, mux) => {
    if (host !== "box" || mux !== "rex") throw new Error("missing scan connection");
    return context.local;
  };
  await dashboardTerminal(context, { tab: "worktrees" }, async ({ see, type }) => {
    await see("remote history");
    await see("primary checkout");
    await see("uncommitted");
    type("c");
    await see("No open window");
    type("r");
    await see("Only linked worktrees");
    type("a");
    await see("Add Worktree");
    await see("available-topic");
    await see("main (in use)");
    type("\x1b");
    await see("Add Worktree", false);
    type("b");
    await see("Set Base Branch");
    await see("available-topic");
    type("\x1b");
    await see("Set Base Branch", false);
    type("d");
    await see("remote.txt");
    await see("WIP: box/main");
    type("\t");
    await see("Review: box/main");
    type("\t");
    await see("WIP: box/main");
    type("a");
    await see("[1/1]");
    type("y");
    await see("No unstaged changes");
    expect(git(app, "show", ":remote.txt")).toBe("new");
    type("u");
    await see("[1/1]");
    expect(git(app, "show", ":remote.txt")).toBe("old");
    type("q");
    await see("WIP: box/main");
    type("q");
    await see("remote.txt", false);
    await see("primary checkout");
    type("\r");
    await see("manage it on 'box'");
  });
  expect(git(app, "branch", "--format=%(refname:short)")).toBe("available-topic\nmain");
  expect(git(app, "status", "--porcelain")).toBe("M remote.txt");
}, 30000);

test("a remote Git ownership refusal can be revisited from either tab via the terminal", async () => {
  await repo("projects/restricted");
  const hosts = { box: { projects: join(root, "projects"), os: "linux", tuios: "box-tui" } };
  context.config = async () => ({ hosts });
  context.ioFor = async () => ({
    ...context.local,
    exec: (argv, opts) => context.local.exec(argv, {
      ...opts,
      env: { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty") },
    }),
  });
  await dashboardTerminal(context, {}, async ({ see, type, text }) => {
    await see("W details");
    for (const keys of ["W", "\tW"]) {
      type(keys);
      await see("Scan warning 1 of 1");
      expect(text().replace(/[│\s]/g, "")).toContain("restricted(Gitownershipcheckfailed)");
      type("W");
      await see("Scan warning 1 of 1", false);
    }
  });
}, 30000);

test("marks the agents of the current Rex session and reads other hosts' Rex servers", async () => {
  const app = await repo("app");
  const projects = join(root, "projects");
  const far = await repo("projects/far", "org/far");
  const hosts = { box: { projects, os: "linux", rex: "box-rex" } };
  context.config = async () => ({ hosts, cleanup: { min_age_secs: 0 } });
  context.ioFor = async () => ({ os: "linux", exec: (argv, opts) => context.local.exec(argv, opts) });
  const servers = {
    local: rexServer({ s1: { w1: { b1: { program: "claude", cwd: app, state: "working" } } } }, "s1"),
    "box-rex": rexServer({ s1: { w1: { r1: { program: "codex", cwd: far, state: "blocked", app: "codex" } } } }),
  };
  rex = (args, host) => servers[host ?? "local"](args);
  context.env.REX_BLOCK = "b0";
  context.cwd = app;

  const { agents, warnings } = await load();

  expect(warnings).toEqual([]);
  expect(agents.map(row => [row.id, row.host, row.project, row.status, row.current])).toEqual([
    ["a:local:b1", "local", "org/app", "working", true],
    ["a:box:r1", "box", "org/far", "waiting", false],
  ]);
  expect(decodeRef(agents[1].session)).toMatchObject({ host: "box-rex", sessionId: "s1", blockId: "r1" });

  // `--mux` names another multiplexer: no Rex server is searched for agents.
  rexCalls = [];
  hosts.box.herdr = "box-herdr";
  expect((await load("herdr")).agents).toEqual([]);
  expect(rexCalls).toEqual(["whoami --json"]);
}, 30000);

test("reports a Rex server that cannot be read only where Rex is in use", async () => {
  const app = await repo("app");
  context.cwd = app;
  expect((await load()).warnings).toEqual([]);

  context.env.REX_BLOCK = "b0";
  const { warnings, worktrees } = await load();
  expect(warnings).toEqual(["local: cannot list Rex agents (no Rex server)"]);
  expect(worktrees).toHaveLength(1);
}, 30000);

test("fills Git details once per worktree and keeps them while the next refresh runs", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  const session = ref("s1", "w1", "b1");
  await lane(topic, { handle: "topic", session, base: "main" });
  seenBy.set(session, seen("working", "Work"));
  rex = rexServer({});
  context.cwd = app;
  const asked = [];
  const details = { merged: "unmerged", checks: "fail", git: { added: 3, deleted: 1, branchAdded: 9, branchDeleted: 2, gone: false }, base: "release" };
  const enrich = async (_context, rows, mux, baseByProject) => {
    asked.push({ paths: rows.map(row => row.path), mux, baseByProject });
    return rows.map(row => (row.path === gitPath(topic) ? { ...row, ...details, pr: { number: 7 } } : { ...row }));
  };

  const snapshot = await refreshWith(context, "rex", null, { "org/app": "release" }, { enrich });

  expect(asked).toEqual([{ paths: [gitPath(app), gitPath(topic)], mux: "rex", baseByProject: { "org/app": "release" } }]);
  for (const row of [snapshot.worktrees[1], snapshot.agents[0]]) {
    expect(row).toMatchObject({ path: gitPath(topic), ...details, pr: { number: 7 }, handle: "topic" });
  }
  expect(snapshot.worktrees[0]).toMatchObject({ path: gitPath(app), git: null, pr: null, base: null });

  const emitted = [];
  const failing = async () => {
    throw new Error("gh is not signed in");
  };
  const again = await refreshWith(context, "rex", shown => emitted.push(shown), {}, { enrich: failing });
  expect(again.warnings).toEqual(["local: cannot read Git details (gh is not signed in)"]);
  for (const shown of [...emitted, again]) expect(shown.agents[0]).toMatchObject(details);
}, 30000);

test("refresh loads Git details on demand", async () => {
  const app = await repo("app");
  context.cwd = app;
  const snapshot = await refresh(context, undefined, null);
  expect(snapshot.worktrees.map(row => [row.id, row.branch])).toEqual([[`w:local:${gitPath(app)}`, "main"]]);
  expect(snapshot.agents).toEqual([]);
}, 30000);

test("opens the interactive dashboard on a terminal and prints a snapshot everywhere else", async () => {
  const app = await repo("app");
  context.cwd = app;
  const opened = [];
  const terminal = on => ({
    interactive: () => on,
    runtime: async () => ({ runDashboard: async (_context, opts) => (opened.push(opts), 3) }),
  });

  expect(await dispatch(context, {}, terminal(true))).toBe(3);
  expect(await dispatch(context, {
    tab: "worktrees", "preview-size": "40", session: true, diff: true, mux: "tmux",
  }, terminal(true))).toBe(3);
  expect(opened).toEqual([{}, { mux: "tmux", tab: "worktrees", previewSize: 40, session: true, diff: true }]);
  expect(output).toBe("");

  for (const args of [{ once: true }, { json: true }]) {
    output = "";
    expect(await dispatch(context, args, terminal(true))).toBe(0);
    expect(output).toContain("org/app");
  }
  expect(JSON.parse(output)).toMatchObject({ unreachable: [], worktrees: [{ branch: "main", path: gitPath(app) }] });
  output = "";
  expect(await dispatch(context, { tab: "agents" }, terminal(false))).toBe(0);
  expect(output.split("\n")[0]).toMatch(/^HOST +PROJECT +BRANCH/);
  expect(opened).toHaveLength(2);
}, 30000);

test("accepts the short flags and rejects values the dashboard cannot use", async () => {
  const app = await repo("app");
  context.cwd = app;
  expect(await main(["dashboard", "-t", "worktrees", "-P", "40", "-s", "-d", "--once"], context), errors).toBe(0);
  expect(output).toContain("org/app");

  for (const [argv, message] of [
    [["--tab", "lanes"], 'unknown tab "lanes"'],
    [["-P", "9"], 'invalid preview size "9"'],
    [["--preview-size", "91"], 'invalid preview size "91"'],
    [["--preview-size", "4x"], 'invalid preview size "4x"'],
    [["--mux", "nope"], 'unknown multiplexer "nope"'],
  ]) {
    errors = "";
    expect(await main(["dashboard", ...argv, "--once"], context)).toBe(2);
    expect(errors).toContain(message);
  }
}, 30000);
