import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/lib/cli.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { gitDir, normalizeGitPath } from "../scripts/lib/git.mjs";
import { writeLane } from "../scripts/lib/lanes.mjs";

let root, context, output, errors;
const date = "2026-06-01T00:00:00Z";

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane dashboard ")));
  output = errors = "";
  context = defaultContext({
    cwd: root,
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now: () => new Date("2026-06-03T00:00:00Z"),
    stdout: { write(text) { output += text; } },
    stderr: { write(text) { errors += text; } },
    driverFor: async () => { throw new Error("unexpected driver probe"); },
  });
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
  git(repo, "worktree", "add", "-q", ...(branch === "detached" ? ["--detach"] : ["-b", branch]), dir);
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
  const file = join(dir, name + ".json");
  await writeFile(file, JSON.stringify(value));
  return file;
}

async function snapshot(...args) {
  output = errors = "";
  expect(await main(["dashboard", "--json", ...args], context), errors).toBe(0);
  return JSON.parse(output);
}

test("the launcher uses the project branch and minimum age and never fetches", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  git(topic, "commit", "-q", "--allow-empty", "-m", "topic");
  git(app, "branch", "release", "topic");
  await writeFile(join(app, ".lane.yaml"), "main_branch: release\ncleanup:\n  min_age: 0\n");
  const cli = fileURLToPath(new URL("../scripts/lane.mjs", import.meta.url));
  const run = () => JSON.parse(execFileSync("node", [cli, "dashboard", "--json"], {
    cwd: app, encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, GIT_ALLOW_PROTOCOL: "" },
  })).worktrees.find(row => row.branch === "topic");
  expect(run()).toMatchObject({ merged: "merged", clean: true, stale: true });
  await writeFile(join(app, ".lane.yaml"), "main_branch: release\ncleanup:\n  min_age: 100000d\n");
  expect(run()).toMatchObject({ merged: "merged", stale: false });
  expect(await readdir(join(app, ".git"))).not.toContain("FETCH_HEAD");
}, 30000);

test("reads Git facts from a nested cwd and protects main, default, kept, dirty and foreign worktrees", async () => {
  const app = await repo("app");
  git(app, "switch", "-q", "-c", "trunk");
  const base = join(root, "default");
  git(app, "worktree", "add", "-q", base, "main");
  const done = tree(app, "done");
  await lane(done);
  const kept = tree(app, "kept");
  await writeFile(join(await gitDir(context.local, kept), "lane-keep"), "");
  const foreign = tree(app, "foreign");
  await lane(foreign, { host: "elsewhere", session: "foreign" });
  tree(app, "detached");
  const dirty = tree(app, "dirty");
  await writeFile(join(dirty, "untracked"), "change");
  const ahead = tree(app, "ahead");
  git(ahead, "commit", "-q", "--allow-empty", "-m", "new");
  context.cwd = join(dirty, "sub");
  await mkdir(context.cwd);

  const { worktrees, unreachable } = await snapshot();
  expect(unreachable).toEqual([]);
  expect(errors).toBe("");
  expect(worktrees).toHaveLength(8);
  const byBranch = Object.fromEntries(worktrees.map(row => [row.branch, row]));
  expect(byBranch.trunk).toMatchObject({ main: true, stale: false });
  expect(byBranch.main).toMatchObject({ main: false, stale: false });
  expect(byBranch.done).toEqual({
    host: "local", project: "org/app", path: normalizeGitPath(done), branch: "done", handle: "same",
    clean: true, merged: "merged", age_secs: 172800, window: false, status: "-", stale: true,
    kept: false, main: false, record: "lane",
  });
  expect(byBranch.kept).toMatchObject({ kept: true, stale: false });
  expect(byBranch.foreign).toMatchObject({ record: "foreign", stale: false, window: null });
  expect(byBranch.dirty).toMatchObject({ clean: false, record: "untracked", stale: false });
  expect(byBranch.ahead).toMatchObject({ clean: true, merged: "unmerged", stale: false });
  expect(byBranch.null).toMatchObject({ branch: null, merged: "merged", handle: null, stale: false });
  expect(await readdir(context.dirs.state).catch(e => e.code)).toBe("ENOENT");

  output = "";
  expect(await main(["dashboard"], context)).toBe(0);
  expect(output).toContain("STALE");
  expect(output).toContain("(detached)");
  expect(output).toContain("managed elsewhere");
}, 30000);

test("window, agent and unknown activity independently prevent stale flags", async () => {
  const app = await repo("app");
  for (const session of ["active", "closed", "shell", "unknown"]) {
    await lane(tree(app, session), { session, mux: session === "unknown" ? "herdr" : "rex" });
  }
  context.cwd = app;
  context.driverFor = async mux => ({
    alive: async session => session === "shell",
    status: async session => {
      if (mux === "herdr") throw new Error("offline");
      return session === "active" ? { state: "working", changedAt: date, activeAt: date, now: date } : null;
    },
  });
  const { worktrees, unreachable } = await snapshot();
  expect(unreachable).toEqual(["local"]);
  expect(errors).toContain("local");
  const byBranch = Object.fromEntries(worktrees.map(row => [row.branch, row]));
  expect(byBranch.active).toMatchObject({ window: false, status: "working", stale: false });
  expect(byBranch.closed).toMatchObject({ window: false, status: "-", stale: true });
  expect(byBranch.shell).toMatchObject({ window: true, status: "-", stale: false });
  expect(byBranch.unknown).toMatchObject({ window: false, status: "-", stale: false });
}, 30000);

test("outside a repo, scans all clones and pointer roots once per host, retaining results when another host fails", async () => {
  const local = await repo("local", "org/local");
  const localTree = tree(local, "local-tree");
  await pointer("local", await lane(localTree, { project: "org/local" }));
  const controller = await repo("controller");
  const projects = join(root, "projects");
  const app = await repo("projects/app");
  const old = await lane(tree(app, "old"), { host: "box", session: "ignored" });
  const forgotten = { ...old, worktree: normalizeGitPath(old.worktree) + "/", forgotten: true, controllerRoot: controller };
  const file = await pointer("old", forgotten);
  await lane(tree(app, "new"), { host: "box" });
  const other = await repo("projects/other", "other/app");
  const remoteTree = tree(other, "other");
  git(remoteTree, "commit", "-q", "--allow-empty", "-m", "merged on origin");
  git(other, "update-ref", "refs/remotes/origin/main", "other");
  await lane(remoteTree, { host: "box", project: "other/app" });
  const outside = await repo("not-under-projects", "org/extra");
  await pointer("extra", await lane(tree(outside, "extra"), { host: "box", project: "org/extra" }));
  await mkdir(join(projects, "unrelated"));

  const refsBefore = git(other, "for-each-ref");
  const requests = [];
  const hosts = {
    down: { projects, os: "linux", rex: "bad" },
    box: { projects, os: "windows", rex: "test", herdr: "test" },
  };
  context.config = async ({ cwd } = {}) => ({
    hosts, cleanup: { min_age_secs: cwd === controller ? 259200 : 0 },
  });
  context.ioFor = async (host, mux) => ({
    os: hosts[host].os,
    async exec(argv, opts) {
      requests.push([host, mux]);
      if (host === "down") throw new Error("offline");
      return context.local.exec(argv, opts);
    },
  });
  const { worktrees, unreachable } = await snapshot("--mux", "herdr");
  expect(requests.sort()).toEqual([["box", "herdr"], ["down", "herdr"]]);
  expect(unreachable).toEqual(["down"]);
  expect(errors).toContain("down");
  expect(worktrees.filter(row => row.main).map(row => [row.host, row.project])).toEqual([
    ["local", "org/app"], ["local", "org/local"], ["box", "org/app"], ["box", "org/extra"], ["box", "other/app"],
  ]);
  expect(worktrees).toHaveLength(10);
  const find = branch => worktrees.find(row => row.branch === branch);
  expect(find("old")).toMatchObject({ record: "forgotten", stale: false, window: null });
  expect(find("new")).toMatchObject({ record: "lane", stale: false, merged: "merged" });
  expect(find("other")).toMatchObject({ record: "lane", merged: "merged", stale: true });
  expect(find("extra")).toMatchObject({ record: "lane", stale: true });
  expect(find("local-tree")).toMatchObject({ record: "lane", stale: true });
  expect(git(other, "for-each-ref")).toBe(refsBefore);
  expect(await readFile(file, "utf8")).toBe(JSON.stringify(forgotten));
  expect((await readdir(join(context.dirs.state, "pointers"))).sort()).toEqual(["extra.json", "local.json", "old.json"]);
}, 30000);

test("rejects an unknown multiplexer", async () => {
  expect(await main(["dashboard", "--mux", "nope"], context)).toBe(2);
  expect(errors).toContain('unknown multiplexer "nope"');
});
