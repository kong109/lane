import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeGitPath } from "../scripts/lib/git.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { refreshWith } from "../scripts/lib/dashboard/data.mjs";
import {
  covers, findAgents, listPanes, paneOnlyRef, panesOf, tmuxCall, tmuxTarget,
} from "../scripts/lib/dashboard/data-tmux.mjs";
import { act } from "../scripts/lib/dashboard/actions.mjs";
import { createDriver } from "../scripts/lib/drivers/tmux.mjs";
import { encodeRef as tuiosRef } from "../scripts/lib/drivers/tuios.mjs";
import { writeLane } from "../scripts/lib/lanes.mjs";

let root, context, seenBy, ran, tmux, ps;
const date = "2026-06-01T00:00:00Z";
const NOW = "2026-06-03T00:00:00.000Z";
const EPOCH = "100-200";

beforeEach(async () => {
  // No spaces: `ps` prints a command line as one string.
  root = await realpath(await mkdtemp(join(tmpdir(), "lane-dashboard-scope-")));
  seenBy = new Map();
  ran = [];
  tmux = ps = null;
  context = defaultContext({
    cwd: root,
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now: () => new Date(NOW),
    stdout: { write() {} },
    stderr: { write() {} },
    driverFor: async () => ({
      alive: async session => seenBy.has(session),
      status: async session => seenBy.get(session) ?? null,
    }),
  });
  for (const name of ["REX_BLOCK", "REX_BIN_DIR", "HERDR_WORKSPACE_ID", "TMUX", "TMUX_PANE", "TUIOS_SESSION"]) {
    delete context.env[name];
  }
  // Rex is absent, and tmux and ps are fakes unless a test starts a private server.
  const exec = context.local.exec;
  context.local = {
    ...context.local,
    async exec(argv, opts) {
      if (argv[0] === "rex") return { code: 1, stdout: "", stderr: "no Rex server" };
      if (argv[0] !== "tmux" && argv[0] !== "ps") return exec(argv, opts);
      ran.push(argv.join(" "));
      const reply = argv[0] === "tmux" ? tmux : ps;
      if (reply === "real") return exec(argv, opts);
      if (reply instanceof Error) return { code: 1, stdout: "", stderr: reply.message };
      return { code: 0, stdout: reply ?? "", stderr: "" };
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

async function repo(name) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", "https://example.invalid/org/app.git");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  return normalizeGitPath(dir);
}

function tree(repo, branch) {
  const dir = join(root, branch);
  git(repo, "worktree", "add", "-q", "-b", branch, dir);
  return normalizeGitPath(dir);
}

async function lane(dir, fields) {
  await writeLane(context.local, {
    worktree: dir, branch: git(dir, "branch", "--show-current"), project: "org/app", host: "local", launch: null, ...fields,
  });
}

/** One line of `tmux list-panes`, for pane `%n` on terminal `pts/n`. */
function pane(n, session, window, command, extra = {}) {
  const { cwd = "/work", title = "box", dead = "0", epoch = EPOCH } = extra;
  const { sessionName = `session ${session}`, windowName = `tab ${window}` } = extra;
  return [
    epoch, session, window, `%${n}`, dead, `/dev/pts/${n}`, command, "1780444740", "box.example", "box",
    sessionName, windowName, cwd, title,
  ].join("\t");
}

function load(mux) {
  return refreshWith(context, mux, null, {}, { enrich: null });
}

const tmuxCalls = () => ran.filter(line => line.startsWith("tmux "));

test("lists each pane once, in session, window and pane order, and drops a title that is only the machine's name", async () => {
  const printed = [
    pane(0, "$0", "@0", "bash"),
    pane(1, "$0", "@1", "claude", { cwd: "/work/app", title: "Fix\tlogin" }),
    pane(2, "$1", "@2", "vim", { cwd: "", title: "box.example", dead: "1" }),
    pane(1, "$1", "@1", "claude", { cwd: "/work/app", title: "Fix\tlogin" }),
    "garbage",
    "",
  ].join("\n");

  const listing = await listPanes(async () => printed);

  expect(listing.epoch).toBe(EPOCH);
  expect(listing.panes).toEqual([
    {
      paneId: "%0", windowId: "@0", sessions: [{ id: "$0", name: "session $0" }], windowName: "tab @0", order: 0, dead: false, tty: "pts/0", command: "bash",
      cwd: "/work", activeAt: "2026-06-02T23:59:00.000Z", title: "",
    },
    {
      paneId: "%1", windowId: "@1", sessions: [{ id: "$0", name: "session $0" }, { id: "$1", name: "session $1" }],
      windowName: "tab @1", order: 1, dead: false, tty: "pts/1", command: "claude",
      cwd: "/work/app", activeAt: "2026-06-02T23:59:00.000Z", title: "Fix\tlogin",
    },
    {
      paneId: "%2", windowId: "@2", sessions: [{ id: "$1", name: "session $1" }], windowName: "tab @2", order: 2, dead: true, tty: "pts/2", command: "vim",
      cwd: null, activeAt: "2026-06-02T23:59:00.000Z", title: "",
    },
  ]);
  expect(await listPanes(async () => { throw new Error("no server running on /tmp/tmux-1000/default"); }))
    .toEqual({ epoch: null, panes: [] });
  await expect(listPanes(async () => { throw new Error("tmux: command not found"); })).rejects.toThrow("not found");
});

test("reaches the server this process runs in, or else the default one", async () => {
  tmux = "";
  await tmuxCall(context)(["list-panes"]);
  context.env.TMUX = "/tmp/private sock,4242,0";
  await tmuxCall(context)(["list-panes"]);
  tmux = new Error("lost server\n");

  expect(ran).toEqual(["tmux list-panes", "tmux -S /tmp/private sock list-panes"]);
  await expect(tmuxCall(context)(["list-panes"])).rejects.toThrow("lost server");
});

test("keeps panes that run an agent and skips shells, plain programs, dead panes and panes already counted", async () => {
  const listing = await listPanes(async () => [
    pane(0, "$0", "@0", "zsh"),
    pane(1, "$0", "@0", "claude", { cwd: "/work/app", title: "Needs approval" }),
    pane(2, "$0", "@1", "node"),
    pane(3, "$0", "@1", "node"),
    pane(4, "$0", "@1", "bash"),
    pane(5, "$0", "@2", "vim", { title: "claude.md" }),
    pane(6, "$0", "@2", "codex", { dead: "1" }),
    pane(7, "$0", "@2", "claude"),
    pane(8, "$0", "@2", "bash"),
  ].join("\n"));
  ps = [
    "  10   10   10 pts/0    -zsh",
    "  20   20   20 pts/2    node /usr/local/bin/gemini --yolo",
    "  30   30   30 pts/3    node server.js",
    "  31   30   30 pts/3    codex-helper --not-the-leader",
    "  40   40   41 pts/4    -bash",
    "  41   41   41 pts/4    bash /home/me/bin/claude-yolo",
    "  42   41   41 pts/4    sleep 5",
    "  50   50   50 pts/5    vim claude.md",
    // A background job of the shell on pts/8, and a daemon with no terminal.
    "  80   80   81 pts/8    codex exec later",
    "  81   81   81 pts/8    -bash",
    "  90   90   -1 ?        claude --daemon",
  ].join("\n");

  const agents = await findAgents(context, listing, new Set(["%7"]), new Date(NOW));

  expect(agents.map(agent => [agent.paneId, agent.kind, agent.cwd, agent.order, agent.seen.title])).toEqual([
    ["%1", "claude", "/work/app", 1, "Needs approval"],
    ["%2", "gemini", "/work", 2, undefined],
    ["%3", "codex", "/work", 3, undefined],
    ["%4", "claude", "/work", 4, undefined],
  ]);
  expect(agents[0].session).toBe(`tmux:pane:%1:%1:${EPOCH}`);
  expect(agents[0].seen).toEqual({
    state: "unknown", changedAt: null, activeAt: "2026-06-02T23:59:00.000Z", now: NOW, app: "claude", title: "Needs approval",
  });
  expect(ran).toEqual(["ps -A -o pid= -o pgid= -o tpgid= -o tty= -o args="]);

  // Panes tmux already names need no process list, and a process list that fails costs only the panes it would name.
  ran.length = 0;
  ps = new Error("ps: not permitted");
  const named = await findAgents(context, { ...listing, panes: [listing.panes[1]] }, new Set(), new Date(NOW));
  expect(named.map(agent => agent.paneId)).toEqual(["%1"]);
  expect(ran).toEqual([]);
  expect((await findAgents(context, listing, new Set(), new Date(NOW))).map(agent => agent.paneId)).toEqual(["%1", "%7"]);
});

test("input checks the exact foreground agent even in panes launched through wrappers", async () => {
  const session = `tmux:pane:%4:%4:${EPOCH}`;
  tmux = pane(4, "$0", "@1", "bash");
  const sent = [];
  context.driverFor = async () => ({
    id: "tmux", alive: async () => true, status: async () => ({ app: "bash", state: "unknown" }),
    send: async (ref, text) => sent.push([ref, text]), keys: async (ref, keys) => sent.push([ref, keys]),
  });
  const row = { session, mux: "tmux", kind: "codex", handle: "topic" };
  const enter = () => act(context, "tmux", "input", row, { event: { type: "key", key: "Enter" } });
  ps = "41 41 41 pts/4 bash /opt/bin/codex";
  await enter();
  for (const foreground of ["bash --norc", "bash -l", "vim", "claude"]) {
    ps = `41 41 42 pts/4 bash /opt/bin/codex\n42 42 42 pts/4 ${foreground}\n43 43 43 pts/5 codex`;
    await expect(enter()).rejects.toThrow("No agent");
    await expect(act(context, "tmux", "send", row, { text: "hello" })).rejects.toThrow("No agent");
  }
  expect(sent).toEqual([[session, ["Enter"]]]);
});

test("tells which panes a lane's reference covers and narrows a reference to its pane", async () => {
  const listing = await listPanes(async () => [
    pane(1, "$0", "@1", "claude"), pane(2, "$0", "@1", "bash"), pane(3, "$0", "@2", "bash"), pane(4, "$1", "@3", "bash"),
  ].join("\n"));
  const ids = session => panesOf(listing, session).map(found => found.paneId);

  expect(tmuxTarget(`tmux:window:@1:%1:${EPOCH}`)).toEqual({ scope: "window", targetId: "@1", paneId: "%1", epoch: EPOCH });
  expect(tmuxTarget(`tmux:window:$1:%1:${EPOCH}`)).toBeNull();
  expect(tmuxTarget("rex:abc")).toBeNull();
  expect(tmuxTarget(null)).toBeNull();

  expect(ids(`tmux:session:$0:%1:${EPOCH}`)).toEqual(["%1", "%2", "%3"]);
  expect(ids(`tmux:window:@1:%1:${EPOCH}`)).toEqual(["%1", "%2"]);
  expect(ids(`tmux:pane:%2:%2:${EPOCH}`)).toEqual(["%2"]);
  // A reference from before the server restarted names nothing, whatever ids the new server reuses.
  expect(ids("tmux:session:$0:%1:999-1")).toEqual([]);
  expect(covers(null, listing.panes[0], EPOCH)).toBe(false);

  expect(paneOnlyRef(`tmux:session:$0:%1:${EPOCH}`)).toEqual({ session: `tmux:pane:%1:%1:${EPOCH}`, narrowed: true });
  expect(paneOnlyRef(`tmux:window:@1:%2:${EPOCH}`)).toEqual({ session: `tmux:pane:%2:%2:${EPOCH}`, narrowed: true });
  expect(paneOnlyRef("rex:abc")).toEqual({ session: "rex:abc", narrowed: false });
});

test("finds tmux agents no lane started, ties each to its lane or worktree and marks the current session", async () => {
  const app = await repo("app");
  const one = tree(app, "one");
  const two = tree(app, "two");
  const own = `tmux:window:@1:%1:${EPOCH}`;
  const idle = `tmux:window:@3:%6:${EPOCH}`;
  await lane(one, { handle: "one", mux: "tmux", session: own, agent: "claude" });
  await lane(two, { handle: "two", mux: "tmux", session: idle, agent: "claude" });
  seenBy.set(own, { state: "unknown", changedAt: null, activeAt: NOW, now: NOW, title: "Lane agent", app: "claude" });
  seenBy.set(idle, null);
  context.cwd = app;
  context.env.TMUX = "/tmp/tmux-1000/default,4242,0";
  context.env.TMUX_PANE = "%0";
  tmux = [
    pane(0, "$0", "@0", "bun", { cwd: app }),
    pane(1, "$0", "@1", "claude", { cwd: one, title: "Lane agent" }),
    pane(2, "$0", "@1", "node", { cwd: one, title: "Second opinion" }),
    pane(3, "$1", "@2", "claude", { cwd: join(app, "src"), title: "By hand" }),
    pane(4, "$1", "@2", "vim", { cwd: app }),
    pane(5, "$1", "@2", "zsh", { cwd: app }),
    pane(6, "$1", "@3", "bash", { cwd: two }),
    pane(7, "$1", "@4", "codex", { cwd: join(root, "elsewhere"), title: "Scratch" }),
  ].join("\n");
  ps = [
    "  20   20   20 pts/2    node /usr/local/bin/codex",
    "  40   40   40 pts/4    vim notes.md",
    "  50   50   50 pts/5    -zsh",
    "  60   60   60 pts/6    -bash",
  ].join("\n");

  const snapshot = await load();

  expect(snapshot.warnings).toEqual([]);
  expect(snapshot.agents.map(row => [row.id, row.mux, row.session, row.handle, row.path, row.kind, row.title, row.current])).toEqual([
    [`a:local:${own}`, "tmux", own, "one", one, "claude", "Lane agent", true],
    ["a:local:tmux:%2", "tmux", `tmux:pane:%2:%2:${EPOCH}`, "one", one, "codex", "Second opinion", true],
    ["a:local:tmux:%3", "tmux", `tmux:pane:%3:%3:${EPOCH}`, null, app, "claude", "By hand", false],
    ["a:local:tmux:%7", "tmux", `tmux:pane:%7:%7:${EPOCH}`, null, normalizeGitPath(join(root, "elsewhere")), "codex", "Scratch", false],
  ]);
  expect(snapshot.agents.map(row => row.lane?.handle ?? null)).toEqual(["one", "one", null, null]);
  expect(snapshot.agents.every(row => row.status === "-" && row.elapsed === null && row.window === true)).toBe(true);
  const worktrees = Object.fromEntries(snapshot.worktrees.map(row => [row.path, row]));
  // A lane keeps its own window. A worktree with none takes the pane of the agent found in it.
  expect([worktrees[one].session, worktrees[one].current]).toEqual([own, true]);
  expect([worktrees[two].session, worktrees[two].current, worktrees[two].status]).toEqual([idle, false, "-"]);
  expect([worktrees[app].mux, worktrees[app].session, worktrees[app].current, worktrees[app].title])
    .toEqual(["tmux", `tmux:pane:%3:%3:${EPOCH}`, false, "By hand"]);
  expect(ran).toEqual([
    `tmux -S /tmp/tmux-1000/default list-panes -a -F ${ran[0].split(" -F ")[1]}`,
    "ps -A -o pid= -o pgid= -o tpgid= -o tty= -o args=",
  ]);

  // Seen from the other session, the same rows change sides.
  context.env.TMUX_PANE = "%5";
  expect((await load()).agents.map(row => row.current)).toEqual([false, false, true, true]);
}, 30000);

test("names each tmux agent's session and window, for the pane its reference reads", async () => {
  const app = await repo("app");
  const one = tree(app, "one");
  const two = tree(app, "two");
  const moved = `tmux:window:@1:%1:${EPOCH}`;
  const linked = `tmux:session:$1:%2:${EPOCH}`;
  const restarted = "tmux:pane:%1:%1:999-1";
  await lane(one, { handle: "one", mux: "tmux", session: moved, extraWindows: [restarted] });
  await lane(two, { handle: "two", mux: "tmux", session: linked });
  for (const session of [moved, linked, restarted]) {
    seenBy.set(session, { state: "unknown", changedAt: null, activeAt: NOW, now: NOW, app: "claude" });
  }
  context.cwd = app;
  // %1 has left the window its lane's reference names, and %2 sits in a window two sessions share.
  const print = windowName => [
    pane(9, "$0", "@1", "bash"),
    pane(1, "$0", "@5", "claude", { sessionName: "main", windowName, cwd: "/tmp/a\tb", title: "x\ty" }),
    pane(2, "$0", "@2", "claude", { sessionName: "main", windowName: "shared" }),
    pane(2, "$1", "@2", "claude", { sessionName: "mirror", windowName: "shared" }),
    pane(3, "$1", "@3", "codex", { sessionName: "mirror", windowName: "", cwd: app }),
  ].join("\n");
  const names = async () => Object.fromEntries((await load("tmux")).agents.map(row => [row.session, [row.sessionName, row.tabName]]));
  tmux = print("build");

  expect(await names()).toEqual({
    [moved]: ["main", "build"],
    [restarted]: [undefined, undefined],
    [linked]: ["mirror", "shared"],
    [`tmux:pane:%3:%3:${EPOCH}`]: ["mirror", undefined],
  });
  tmux = print("release");
  expect((await names())[moved]).toEqual(["main", "release"]);
}, 30000);

test("asks tmux only when it is in use, and stays quiet where no server runs", async () => {
  const app = await repo("app");
  context.cwd = app;
  tmux = pane(3, "$1", "@2", "claude", { cwd: app });

  expect((await load()).agents).toEqual([]);
  context.env.TMUX = "/tmp/tmux-1000/default,4242,0";
  expect((await load("rex")).agents).toEqual([]);
  expect((await load("herdr")).agents).toEqual([]);
  expect(ran).toEqual([]);

  delete context.env.TMUX;
  const asked = await load("tmux");
  expect(asked.agents.map(row => [row.id, row.current])).toEqual([["a:local:tmux:%3", false]]);
  expect(tmuxCalls()).toHaveLength(1);
  expect(tmuxCalls()[0]).toStartWith("tmux list-panes -a ");

  tmux = new Error("no server running on /tmp/tmux-1000/default");
  const none = await load("tmux");
  expect([none.agents, none.warnings]).toEqual([[], []]);
  tmux = new Error("tmux: command not found");
  expect((await load("tmux")).warnings).toEqual(["local: cannot list tmux panes (tmux: command not found)"]);
}, 30000);

test("marks the lanes of the current tuios session", async () => {
  const app = await repo("app");
  const here = tuiosRef({ v: 1, kind: "window", host: null, session: "work", windowId: "w1", workspace: 1 });
  const away = tuiosRef({ v: 1, kind: "window", host: null, session: "other", windowId: "w2", workspace: 1 });
  const far = tuiosRef({ v: 1, kind: "window", host: "box", session: "work", windowId: "w3", workspace: 1 });
  for (const [name, session] of [["here", here], ["away", away], ["far", far]]) {
    await lane(tree(app, name), { handle: name, mux: "tuios", session, agent: "claude" });
    seenBy.set(session, { state: "working", changedAt: NOW, activeAt: NOW, now: NOW, app: "claude" });
  }
  context.cwd = app;
  const flags = async () => Object.fromEntries((await load()).agents.map(row => [row.handle, row.current]));

  expect(await flags()).toEqual({ here: false, away: false, far: false });
  context.env.TUIOS_SESSION = "work";
  expect(await flags()).toEqual({ here: true, away: false, far: false });
  const worktrees = (await load()).worktrees.filter(row => row.current).map(row => row.handle);
  expect(worktrees).toEqual(["here"]);
  expect(ran).toEqual([]);
}, 30000);

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

test.skipIf(!hasTmux)("reads a real tmux server, and closing a found agent closes its pane alone", async () => {
  const app = await repo("app");
  const bin = join(root, "bin");
  await mkdir(bin);
  // Avoid aliasing a multicall binary such as coreutils through a symlink.
  await writeFile(join(bin, "claude"), "#!/bin/sh\nsleep 600\n:\n", { mode: 0o755 });
  await writeFile(join(bin, "codex"), "sleep 600\n:\n");
  const socket = join(root, "tmux.sock");
  const run = (...args) => execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], {
    encoding: "utf8", env: { ...process.env, TMUX: "", SHELL: "/bin/sh" },
  }).trim();
  try {
    run("new-session", "-d", "-s", "main", "-n", "build", "-x", "120", "-y", "40", "-c", app, "/bin/sh");
    const shell = run("display-message", "-p", "-t", "main", "#{pane_id}");
    const claude = run("split-window", "-d", "-t", shell, "-c", app, "-P", "-F", "#{pane_id}", join(bin, "claude"));
    const codex = run("split-window", "-d", "-t", shell, "-c", root, "-P", "-F", "#{pane_id}", "/bin/sh", join(bin, "codex"));
    const sleeper = run("split-window", "-d", "-t", shell, "-c", app, "-P", "-F", "#{pane_id}", "exec sleep 600");
    const other = run("new-session", "-d", "-s", "other", "-c", app, "-P", "-F", "#{pane_id}", join(bin, "claude"));
    run("select-pane", "-t", claude, "-T", "Fix login");
    const epoch = run("display-message", "-p", "#{pid}-#{start_time}");
    context.cwd = app;
    context.env.TMUX = `${socket},1,0`;
    context.env.TMUX_PANE = shell;
    tmux = ps = "real";

    // tmux can report the command before its child changes to the requested directory.
    let snapshot;
    for (let attempt = 0; attempt < 50; attempt++) {
      snapshot = await load();
      if (snapshot.agents.length === 3 && snapshot.agents.every(row => row.cwd === app || row.cwd === root)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    const ref = id => `tmux:pane:${id}:${id}:${epoch}`;
    const rows = Object.fromEntries(snapshot.agents.map(row => [row.session, row]));
    expect(Object.keys(rows).sort()).toEqual([ref(claude), ref(codex), ref(other)].sort());
    expect(rows[ref(claude)]).toMatchObject({
      mux: "tmux", kind: "claude", path: app, title: "Fix login", current: true, lane: null,
      sessionName: "main", tabName: "build",
    });
    expect(rows[ref(codex)]).toMatchObject({ kind: "codex", path: root, current: true });
    expect(rows[ref(other)]).toMatchObject({ kind: "claude", path: app, current: false, sessionName: "other" });
    expect(snapshot.warnings).toEqual([]);

    // The driver acts on a found agent through its reference, and closes only that pane.
    const driver = createDriver({ env: { ...context.env } });
    expect(await driver.alive(ref(claude))).toBe(true);
    expect(await driver.isCurrent(ref(claude))).toBe(false);
    await driver.close(ref(claude));
    expect(run("list-panes", "-a", "-F", "#{pane_id}").split("\n").sort()).toEqual([shell, codex, sleeper, other].sort());
    expect((await load()).agents.map(row => row.session).sort()).toEqual([ref(codex), ref(other)].sort());
  } finally {
    spawnSync("tmux", ["-S", socket, "kill-server"]);
  }
}, 30000);
