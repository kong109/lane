import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { dialogEvent, openDialog } from "../scripts/lib/dashboard/dialogs.mjs";
import { enrich } from "../scripts/lib/dashboard/metadata.mjs";

// Every repository here is a throwaway fixture under a temporary directory, and `gh` is scripted.

let root, context, calls, pulls;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane sweep ")));
  calls = { gh: [], node: [], act: [] };
  pulls = [];
  context = defaultContext({
    cwd: root,
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now: () => new Date("2026-06-03T00:00:00Z"),
    stdout: { write() { throw new Error("unexpected output"); } },
    stderr: { write() { throw new Error("unexpected output"); } },
    driverFor: async () => { throw new Error("unexpected driver probe"); },
  });
  const real = context.local.exec;
  context.local.exec = async (argv, opts) => {
    if (argv[0] === "gh") {
      calls.gh.push(argv);
      const nodes = typeof pulls === "function" ? pulls(argv) : pulls;
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes } } } }), stderr: "" };
    }
    if (argv[0] === "node") calls.node.push(argv);
    return real(argv, { ...opts, env: { ...opts?.env, ...gitEnv() } });
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function gitEnv() {
  return {
    GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_GLOBAL: join(root, "empty"), GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv() } }).trim();
}

async function commit(dir, file) {
  await writeFile(join(dir, file), `${file}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

/** A repository whose `origin` URL names a GitHub project and whose fetches come from a bare fixture. */
async function repo(name = "app", project = "org/app") {
  const remote = join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = join(root, name);
  await mkdir(dir);
  git(dir, "init", "-q", "-b", "main");
  await commit(dir, "base");
  git(dir, "remote", "add", "origin", `https://github.com/${project}.git`);
  git(dir, "config", `url.${remote}.insteadOf`, `https://github.com/${project}.git`);
  git(dir, "push", "-q", "-u", "origin", "main");
  return dir;
}

function tree(app, branch, from = "main") {
  const dir = join(root, `wt-${branch.replaceAll("/", "-")}`);
  git(app, "worktree", "add", "-q", "--no-track", "-b", branch, dir, from);
  return dir;
}

/** Publish a branch with tracking, then delete it on the remote as GitHub does after a merge. */
function publish(dir, { thenDelete = false } = {}) {
  const branch = git(dir, "branch", "--show-current");
  git(dir, "push", "-q", "-u", "origin", branch);
  if (thenDelete) {
    git(dir, "push", "-q", "origin", `:${branch}`);
    git(dir, "fetch", "-q", "--prune", "origin");
  }
}

/** A row as the dashboard scan reports it: clean, old enough to sweep, merge state not yet judged. */
function row(path, fields = {}) {
  const branch = git(path, "branch", "--show-current") || null;
  return {
    id: branch ?? path, host: "local", project: "org/app", handle: branch, path, branch,
    merged: "unmerged", clean: true, status: "-", record: "lane", stale: true, main: false, kept: false,
    lane: null, mux: null, ...fields,
  };
}

function pull(number, head, state, oid) {
  return {
    number, title: `PR ${number}`, url: `https://github.com/org/app/pull/${number}`, state,
    headRefName: head, headRefOid: oid, isCrossRepository: false,
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    closingIssuesReferences: { nodes: [] },
  };
}

/** @returns {Record<string, string>} the `-f` fields of a recorded gh call */
function fields(argv) {
  const out = {};
  argv.forEach((arg, idx) => {
    if (arg === "-f") out[argv[idx + 1].split("=")[0]] = argv[idx + 1].slice(argv[idx + 1].indexOf("=") + 1);
  });
  return out;
}

function services(cwd = root) {
  return {
    context: { ...context, cwd },
    mux: "rex",
    commands: () => [],
    async act(action, target, options) {
      calls.act.push([action, target.id, options]);
    },
    progress() {},
  };
}

async function sweep(rows, overrides = {}, cwd) {
  const state = {
    tab: "worktrees", mode: "normal", project: null, baseByProject: {},
    snapshot: { worktrees: rows, agents: [], warnings: [] }, rows, index: 0, message: "", dialog: null, diff: null,
    ...overrides,
  };
  const used = services(cwd);
  await openDialog(state, "sweep", used);
  return { state, services: used, items: state.dialog.items };
}

test("offers a locally merged branch only when it tracks no upstream", async () => {
  const app = await repo();
  const local = tree(app, "local");
  const pushed = tree(app, "pushed");
  publish(pushed);
  const ahead = tree(app, "ahead");
  await commit(ahead, "work");

  const rows = await enrich(context, [row(app, { main: true }), row(local), row(pushed), row(ahead)]);

  expect(rows.map(({ branch, merged, git: { upstream } }) => [branch, merged, upstream])).toEqual([
    ["main", "merged", true], ["local", "merged", false], ["pushed", "merged", true], ["ahead", "unmerged", false],
  ]);
  expect((await sweep(rows)).items).toEqual(["[x] local (merged locally)"]);
  // A record without Git facts, as older callers and mocks pass, still counts as tracking nothing.
  const bare = rows.map((item) => ({ ...item, git: null }));
  expect((await sweep(bare)).items).toEqual(["[x] local (merged locally)", "[x] pushed (merged locally)"]);
});

test("judges merged against the base chosen for the project, keyed by the row's project", async () => {
  const app = await repo();
  const release = tree(app, "release");
  await commit(release, "shipped");
  const topic = tree(app, "topic", "release");
  const input = [row(app, { main: true }), row(release), row(topic, { merged: "merged" })];

  const onMain = await enrich(context, input);
  expect(onMain.map(({ base, merged }) => [base, merged])).toEqual([
    ["main", "merged"], ["main", "unmerged"], ["main", "unmerged"],
  ]);
  expect((await sweep(onMain)).items).toEqual([]);

  // The key is `row.project`, the name the base dialog writes; other keys and unsafe names are ignored.
  const chosen = await enrich(context, input, undefined, { "org/app": "release", app: "nope", "org/other": "topic" });
  expect(chosen.map(({ base, merged, git: { trunk } }) => [base, merged, trunk])).toEqual([
    ["release", "merged", false], ["release", "unmerged", true], ["release", "merged", false],
  ]);
  // The base branch itself is never swept, even from a linked worktree.
  expect((await sweep(chosen, { baseByProject: { "org/app": "release" } })).items).toEqual(["[x] topic (merged locally)"]);
  expect((await sweep(chosen.map((item) => ({ ...item, git: null })))).items).toEqual(["[x] topic (merged locally)"]);
});

test("keeps merged and closed pull requests and a gone upstream as reasons", async () => {
  const app = await repo();
  const squashed = tree(app, "squashed");
  const squashedTip = await commit(squashed, "one");
  const closed = tree(app, "closed");
  const closedTip = await commit(closed, "two");
  const gone = tree(app, "gone");
  await commit(gone, "three");
  publish(gone, { thenDelete: true });
  const behind = tree(app, "behind");
  await commit(behind, "four");
  git(behind, "branch", "reviewed");
  const reviewedTip = await commit(tree(app, "more", "reviewed"), "five");
  git(app, "worktree", "remove", join(root, "wt-more"));
  const open = tree(app, "open");
  const openTip = await commit(open, "six");
  pulls = [
    pull(1, "squashed", "MERGED", squashedTip), pull(2, "closed", "CLOSED", closedTip),
    pull(3, "behind", "MERGED", reviewedTip), pull(4, "open", "OPEN", openTip),
  ];

  const rows = await enrich(context, [row(app, { main: true }), ...[squashed, closed, gone, behind, open].map((dir) => row(dir))]);

  expect(rows.map(({ pr }) => pr?.outdated ?? false)).toEqual([false, false, false, false, false, false]);
  expect(rows[3].git).toMatchObject({ gone: true, upstream: true });
  expect((await sweep(rows)).items).toEqual([
    "[x] squashed (PR merged)", "[ ] closed (PR closed, keep branch)", "[ ] gone (upstream gone, keep branch)", "[x] behind (PR merged)",
  ]);
  // Only the branch that trails its pull request needed a second look on the host.
  expect(calls.node).toHaveLength(2);
  await enrich(context, rows);
  expect(calls.node).toHaveLength(3);
});

test("ignores an older pull request when the reused branch holds new commits", async () => {
  const app = await repo();
  const old = await commit(tree(app, "scratch"), "old");
  git(app, "worktree", "remove", join(root, "wt-scratch"));
  git(app, "branch", "-q", "-D", "scratch");
  await commit(app, "later");

  const reused = tree(app, "feature");
  await commit(reused, "new work");
  const extended = tree(app, "extended");
  const reviewed = await commit(extended, "reviewed");
  await commit(extended, "after review");
  const fresh = tree(app, "fresh");
  const unknown = tree(app, "unknown");
  await commit(unknown, "local only");
  const regone = tree(app, "regone");
  const pushedTip = await commit(regone, "pushed");
  publish(regone, { thenDelete: true });
  await commit(regone, "after the merge");
  pulls = [
    pull(1, "feature", "MERGED", old), pull(2, "extended", "CLOSED", reviewed), pull(3, "fresh", "MERGED", old),
    pull(4, "unknown", "MERGED", "0123456789abcdef0123456789abcdef01234567"), pull(5, "regone", "MERGED", pushedTip),
  ];

  const rows = await enrich(context, [row(app, { main: true }), ...[reused, extended, fresh, unknown, regone].map((dir) => row(dir))]);

  expect(rows.map(({ branch, pr }) => [branch, pr?.number ?? null, pr?.outdated ?? false])).toEqual([
    ["main", null, false], ["feature", 1, true], ["extended", 2, true], ["fresh", 3, true],
    ["unknown", 4, true], ["regone", 5, true],
  ]);
  // `fresh` has no commits of its own, so the base holds all of it; the old pull request plays no part.
  // `regone` lost its upstream, which stays a reason, but commits made since are never ticked for removal.
  const { state, services: used, items } = await sweep(rows);
  expect(items).toEqual(["[x] fresh (merged locally)", "[ ] regone (upstream gone, new commits)"]);
  expect(await dialogEvent(state, { type: "key", key: "Enter", raw: "" }, used)).toEqual({ type: "refresh" });
  expect(calls.act).toEqual([["remove", "fresh", { keepBranch: false, force: false }]]);
});

test("never ticks the current, default, kept, foreign, dirty or unknown worktree", async () => {
  const app = await repo();
  const names = ["current", "kept", "foreign", "dirty", "unknown", "edited", "busy", "done"];
  const dirs = Object.fromEntries(names.map((name) => [name, tree(app, name)]));
  const tips = {};
  for (const name of names) tips[name] = await commit(dirs[name], name);
  await writeFile(join(dirs.edited, "edited"), "changed after the scan\n");
  const trunk = join(root, "wt-trunk");
  git(app, "checkout", "-q", "--detach");
  git(app, "worktree", "add", "-q", trunk, "main");
  pulls = [...names.map((name, idx) => pull(idx + 1, name, "MERGED", tips[name])), pull(20, "main", "MERGED", git(app, "rev-parse", "main"))];

  const rows = await enrich(context, [
    row(app, { main: true }), row(trunk), row(dirs.current), row(dirs.kept, { kept: true }),
    row(dirs.foreign, { record: "foreign" }), row(dirs.dirty, { clean: false }), row(dirs.unknown, { clean: null }),
    row(dirs.edited), row(dirs.busy, { status: "working" }), row(dirs.done),
  ]);

  expect(rows.every(({ pr }) => pr?.state === "MERGED" || pr === null)).toBe(true);
  expect(rows[1]).toMatchObject({ branch: "main", pr: { number: 20 }, git: { trunk: true } });
  const { state, services: used, items } = await sweep(rows, {}, join(dirs.current, "src"));
  expect(items).toEqual([
    "[ ] dirty (PR merged, dirty)", "[ ] unknown (PR merged, state unknown)", "[ ] edited (PR merged, dirty)",
    "[ ] busy (PR merged, agent working)", "[x] done (PR merged)",
  ]);
  // Space cannot tick a worktree whose changes are uncommitted or unknown.
  for (const index of [0, 1, 2]) {
    state.dialog.index = index;
    await dialogEvent(state, { type: "key", key: " ", raw: "" }, used);
  }
  expect(state.dialog.items.filter((item) => item.startsWith("[x]"))).toEqual(["[x] done (PR merged)"]);
  await dialogEvent(state, { type: "key", key: "Enter", raw: "" }, used);
  expect(calls.act).toEqual([["remove", "done", { keepBranch: false, force: false }]]);
});

test("asks GitHub once per repository, by the origin of each worktree, with branch names as variables", async () => {
  const app = await repo();
  const other = await repo("other", "org/other");
  const topic = tree(app, "topic");
  const tip = await commit(topic, "work");
  pulls = (argv) => (fields(argv).name === "app" ? [pull(7, "topic", "MERGED", tip)] : [pull(8, "topic", "MERGED", tip)]);

  // The second row's project label is wrong on purpose: the repository comes from its origin URL.
  const rows = await enrich(context, [row(topic), row(other, { project: "org/app", main: true })]);

  expect(rows[0].pr).toEqual({
    number: 7, title: "PR 7", url: "https://github.com/org/app/pull/7", state: "MERGED", checks: null, issues: "",
  });
  expect(rows[1].pr).toBeNull();
  expect(calls.gh).toHaveLength(2);
  const sent = calls.gh.map(fields).sort((a, b) => a.name.localeCompare(b.name));
  expect(sent.map(({ owner, name }) => `${owner}/${name}`)).toEqual(["org/app", "org/other"]);
  expect(sent[0].b0).toBe("refs/heads/topic");
  expect(sent[1].b0).toBe("refs/heads/main");
  for (const { query } of sent) {
    expect(query).toContain("headRefName headRefOid isCrossRepository");
    expect(query).not.toMatch(/topic|main\b/);
  }
  expect(calls.gh.every((argv) => argv.slice(0, 5).join(" ") === "gh api graphql --hostname github.com")).toBe(true);
});
