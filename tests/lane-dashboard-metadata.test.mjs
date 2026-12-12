import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultContext } from "../scripts/lib/context.mjs";
import { enrich, gitLog, GH_FRESH_MS, GH_RETRY_MS } from "../scripts/lib/dashboard/metadata.mjs";

let root, context, clock, calls, github;
const date = "2026-06-01T00:00:00Z";

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane metadata ")));
  clock = Date.parse("2026-06-03T00:00:00Z");
  calls = { gh: [], node: [], other: [] };
  github = () => ({ code: 0, stdout: JSON.stringify(reply()), stderr: "" });
  context = defaultContext({
    cwd: root,
    dirs: { config: join(root, "config"), state: join(root, "state") },
    now: () => new Date(clock),
    stdout: { write() { throw new Error("unexpected output"); } },
    stderr: { write() { throw new Error("unexpected output"); } },
    driverFor: async () => { throw new Error("unexpected driver probe"); },
  });
  const real = context.local.exec;
  context.local.exec = async (argv, opts) => {
    if (argv[0] === "gh") {
      calls.gh.push(argv);
      return github(argv, opts);
    }
    calls[argv[0] === "node" ? "node" : "other"].push(argv);
    return real(argv, { ...opts, env: { ...opts?.env, ...gitEnv() } });
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function gitEnv() {
  return {
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_GLOBAL: join(root, "empty"), GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv() } }).trim();
}

async function commit(dir, file, lines, message = file) {
  await writeFile(join(dir, file), Array.from({ length: lines }, (_, idx) => `${file} ${idx}\n`).join(""));
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", message);
}

async function repo(name, project = "org/app") {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", `https://user:secret@github.com/${project}.git`);
  await commit(dir, "base", 3);
  return dir;
}

function tree(repo, branch, from = "main") {
  const dir = join(root, branch.replaceAll("/", "-"));
  git(repo, "worktree", "add", "-q", "-b", branch, dir, from);
  return dir;
}

function row(path, fields = {}) {
  return {
    id: path, host: "local", project: "org/app", path,
    branch: "branch" in fields ? fields.branch : git(path, "branch", "--show-current") || null,
    lane: null, mux: null, title: "kept", ...fields,
  };
}

function pull(number, head, fields = {}) {
  return {
    number, title: `PR ${number}`, url: `https://github.com/org/app/pull/${number}`, state: "OPEN",
    headRefName: head, isCrossRepository: false,
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    closingIssuesReferences: { nodes: [] },
    ...fields,
  };
}

function rollup(state) {
  return { commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] } };
}

function reply(pulls = [], refs = {}) {
  return { data: { repository: { pullRequests: { nodes: pulls }, ...refs } } };
}

/** @returns {Record<string, string>} the `-f` fields of a recorded gh call */
function fields(argv) {
  const out = {};
  argv.forEach((arg, idx) => {
    if (arg === "-f") out[argv[idx + 1].split("=")[0]] = argv[idx + 1].slice(argv[idx + 1].indexOf("=") + 1);
  });
  return out;
}

test("counts uncommitted and branch changes against the default branch", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  await commit(topic, "feature", 5);
  await writeFile(join(topic, "base"), "base 0\nchanged\nbase 2\nextra\n");
  await writeFile(join(topic, "untracked"), "not counted\n");
  await commit(app, "later", 7);

  const input = [row(app), row(topic)];
  const [main, branch] = await enrich(context, input);

  expect(main).toMatchObject({ base: "main", git: { added: 0, deleted: 0, branchAdded: 0, branchDeleted: 0, gone: false } });
  expect(branch).toMatchObject({ base: "main", git: { added: 2, deleted: 1, branchAdded: 5, branchDeleted: 0, gone: false } });
  expect(branch).toMatchObject({ id: topic, title: "kept", lane: null, pr: null, checks: null });
  expect(input[1].git).toBeUndefined();
  expect(calls.node).toHaveLength(1);
  expect(calls.other).toHaveLength(0);
});

test("uses the remote default branch, counts unpushed commits on it and reports a gone upstream", async () => {
  const upstream = join(root, "upstream.git");
  git(root, "init", "-q", "--bare", "-b", "trunk", upstream);
  const app = join(root, "app");
  await mkdir(app);
  git(app, "init", "-q", "-b", "trunk");
  await commit(app, "base", 3);
  git(app, "remote", "add", "origin", upstream);
  git(app, "push", "-q", "-u", "origin", "trunk");
  git(app, "remote", "set-head", "origin", "trunk");
  const topic = tree(app, "topic", "trunk");
  await commit(topic, "feature", 4);
  git(topic, "push", "-q", "-u", "origin", "topic");
  git(app, "update-ref", "-d", "refs/remotes/origin/topic");
  await commit(app, "unpushed", 2);
  // A stale local default branch must not count upstream commits as branch changes.
  const fresh = tree(app, "fresh", "trunk");
  git(app, "update-ref", "refs/remotes/origin/trunk", "trunk");
  git(app, "reset", "-q", "--hard", "HEAD~1");
  git(app, "branch", "main");

  const [main, gone, ahead] = await enrich(context, [row(app), row(topic), row(fresh)]);

  expect(main).toMatchObject({ base: "trunk", git: { branchAdded: 0, gone: false } });
  expect(gone).toMatchObject({ base: "trunk", git: { branchAdded: 4, gone: true } });
  expect(ahead).toMatchObject({ base: "trunk", git: { branchAdded: 0, branchDeleted: 0 } });
  await commit(app, "local", 6);
  const before = git(app, "for-each-ref");
  expect((await enrich(context, [row(app)]))[0].git).toMatchObject({ branchAdded: 6, branchDeleted: 0 });
  expect(git(app, "for-each-ref")).toBe(before);
  expect(await readdir(join(app, ".git"))).not.toContain("FETCH_HEAD");
  expect(calls.gh).toHaveLength(0);
});

test("prefers the chosen project base, then the lane base, and ignores bases that do not exist", async () => {
  const app = await repo("app");
  const release = tree(app, "release");
  await commit(release, "shipped", 10);
  const topic = tree(app, "topic", "release");
  await commit(topic, "feature", 2);
  const detached = join(root, "detached");
  git(app, "worktree", "add", "-q", "--detach", detached, "topic");

  const byLane = await enrich(context, [row(topic, { lane: { base: "release", mux: "rex" } }), row(detached)]);
  expect(byLane[0]).toMatchObject({ base: "release", git: { branchAdded: 2 } });
  expect(byLane[1]).toMatchObject({ branch: null, base: "main", git: { branchAdded: 12, gone: false }, pr: null });

  const chosen = await enrich(context, [row(topic, { lane: { base: "release" } })], undefined, { "org/app": "main" });
  expect(chosen[0]).toMatchObject({ base: "main", git: { branchAdded: 12 } });

  const missing = await enrich(context, [row(topic, { lane: { base: "release" } })], undefined, {
    "org/app": "--output=nope", "other/app": "release",
  });
  expect(missing[0]).toMatchObject({ base: "release", git: { branchAdded: 2 } });
});

test("reads pull requests, checks and closing issues with one request per repository", async () => {
  const app = await repo("app");
  const other = await repo("other", "org/other");
  const paths = Object.fromEntries(["open", "merged", "fork", "bare", "quiet"].map((name) => [name, tree(app, name)]));
  github = (argv) => {
    const sent = fields(argv);
    if (sent.name === "other") return { code: 0, stdout: JSON.stringify(reply()), stderr: "" };
    const alias = Object.keys(sent).find((key) => sent[key] === "refs/heads/bare");
    return {
      code: 0, stderr: "",
      stdout: JSON.stringify(reply([
        pull(9, "open", { state: "CLOSED" }),
        pull(8, "open", {
          title: "Fix \x1b[31mred\x1b[0m\x07 \x1b]0;owned\x07title\nnow", ...rollup("FAILURE"),
          closingIssuesReferences: { nodes: [
            { number: 12, repository: { nameWithOwner: "Org/App" } },
            { number: 7, repository: { nameWithOwner: "other/repo" } },
          ] },
        }),
        pull(7, "merged", { state: "MERGED", ...rollup("SUCCESS") }),
        pull(6, "merged", { state: "CLOSED" }),
        pull(5, "fork", { isCrossRepository: true }),
        pull(4, "quiet", { url: "javascript:alert(1)", ...rollup("EXPECTED") }),
        { number: "3", headRefName: "bare", state: "OPEN" },
      ], { [alias]: { target: { statusCheckRollup: { state: "PENDING" } } } })),
    };
  };

  const rows = await enrich(context, [...Object.values(paths).map((path) => row(path)), row(app), row(other, { project: "org/other" })]);
  const by = Object.fromEntries(rows.map((item) => [item.branch, item]));

  expect(by.open.pr).toEqual({
    number: 8, title: "Fix red title now", url: "https://github.com/org/app/pull/8", state: "OPEN",
    checks: "fail", issues: "#12 other/repo#7",
  });
  expect(by.open.checks).toBe("fail");
  expect(by.merged.pr).toMatchObject({ number: 7, state: "MERGED", checks: "pass", issues: "" });
  expect(by.fork).toMatchObject({ pr: null, checks: null });
  expect(by.bare).toMatchObject({ pr: null, checks: "pending" });
  expect(by.quiet.pr).toMatchObject({ number: 4, url: "", checks: "pending" });
  expect(rows.at(-1)).toMatchObject({ pr: null, checks: null });

  expect(calls.gh).toHaveLength(2);
  const sent = fields(calls.gh.find((argv) => fields(argv).name === "app"));
  expect(sent).toMatchObject({ owner: "org", name: "app" });
  expect(Object.values(sent).filter((value) => value.startsWith("refs/heads/")).sort()).toEqual(
    ["bare", "fork", "main", "merged", "open", "quiet"].map((name) => `refs/heads/${name}`),
  );
  expect(sent.query).not.toMatch(/open|merged|quiet|secret/);
  expect(JSON.stringify(calls.gh)).not.toContain("secret");
  expect(JSON.stringify(rows)).not.toContain("secret");
  expect(calls.gh[0].slice(0, 5)).toEqual(["gh", "api", "graphql", "--hostname", "github.com"]);
});

test("caches GitHub answers, keeps them through failures and backs off when GitHub is unavailable", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  let answer = () => ({ code: 0, stdout: JSON.stringify(reply([pull(1, "topic", rollup("PENDING"))])), stderr: "" });
  github = (...args) => answer(...args);
  const load = async (...paths) => enrich(context, paths.map((path) => row(path)));

  expect((await load(topic))[0].pr).toMatchObject({ number: 1, checks: "pending" });
  await load(topic);
  expect(calls.gh).toHaveLength(1);

  const extra = tree(app, "extra");
  await load(topic, extra);
  expect(calls.gh).toHaveLength(2);

  clock += GH_FRESH_MS;
  answer = () => ({ code: 1, stdout: "", stderr: "HTTP 502" });
  expect((await load(topic))[0].pr).toMatchObject({ number: 1 });
  expect(calls.gh).toHaveLength(3);
  await load(topic);
  expect(calls.gh).toHaveLength(3);

  clock += GH_RETRY_MS;
  answer = () => ({ code: 0, stdout: JSON.stringify(reply([pull(1, "topic", { state: "MERGED" })])), stderr: "" });
  const [both] = await Promise.all([load(topic), load(topic)]);
  expect(both[0].pr).toMatchObject({ state: "MERGED", checks: null });
  expect(calls.gh).toHaveLength(4);

  clock += GH_FRESH_MS;
  answer = () => { throw new Error('failed to run "gh": spawn gh ENOENT'); };
  const other = await repo("other", "org/other");
  const rows = await enrich(context, [row(topic), row(other, { project: "org/other", pr: { number: 5 }, checks: "pass" })]);
  expect(rows[0].pr).toMatchObject({ number: 1 });
  expect(rows[1]).toMatchObject({ pr: { number: 5 }, checks: "pass", git: { added: 0 } });
  const tried = calls.gh.length;
  await load(topic, other);
  expect(calls.gh).toHaveLength(tried);
});

test("skips repositories that are not on a GitHub style remote and survives broken worktrees", async () => {
  const app = await repo("app");
  git(app, "remote", "set-url", "origin", join(root, "elsewhere.git"));
  const gone = join(root, "missing");

  const rows = await enrich(context, [
    row(app, { project: "app" }),
    { id: "x", host: "local", project: "app", path: gone, branch: "topic", git: { added: 9 }, base: "old" },
  ]);

  expect(rows[0]).toMatchObject({ git: { added: 0 }, base: "main", pr: null });
  expect(rows[1]).toMatchObject({ id: "x", git: { added: 9 }, base: "old", pr: null });
  expect(calls.gh).toHaveLength(0);
  expect(await enrich(context, [])).toEqual([]);
});

test("inspects each host with one script and keeps rows of unreachable hosts", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  await commit(topic, "feature", 3);
  const seen = [];
  context.ioFor = async (host, mux) => {
    seen.push([host, mux]);
    if (host === "down") throw new Error("unreachable");
    return { os: "linux", exec: (argv, opts) => context.local.exec(argv, opts) };
  };
  context.config = async () => ({ hosts: { quiet: { os: "linux", herdr: "quiet-box" } } });

  const rows = await enrich(context, [
    row(topic, { host: "box", lane: { mux: "tuios" } }),
    row(app, { host: "down", mux: "rex", git: null }),
    row(app, { host: "box" }),
    row(topic, { host: "quiet" }),
    row(topic, { host: "lost" }),
  ], undefined);

  expect(rows.map((item) => item.host)).toEqual(["box", "down", "box", "quiet", "lost"]);
  expect(rows[0].git).toMatchObject({ branchAdded: 3 });
  expect(rows[1]).toMatchObject({ git: null, base: null });
  expect(rows[2].git).toMatchObject({ branchAdded: 0 });
  expect(rows[3].git).toMatchObject({ branchAdded: 3 });
  expect(rows[4].git).toBeNull();
  expect(seen.sort()).toEqual([["box", "tuios"], ["down", "rex"], ["quiet", "herdr"]]);
  expect(calls.node).toHaveLength(2);
  expect(calls.gh).toHaveLength(1);

  seen.length = 0;
  await enrich(context, [row(topic, { host: "box", mux: "tuios" })], "rex");
  expect(seen).toEqual([["box", "rex"]]);
});

test("shows Git details and a colored log without unsafe terminal controls", async () => {
  const app = await repo("app");
  const topic = tree(app, "topic");
  await commit(topic, "feature", 3, "add \x1b]0;owned\x07feature\x1b[2J\there");
  const [enriched] = await enrich(context, [row(topic)]);

  const text = await gitLog(context, enriched);
  const lines = text.split("\n");

  expect(lines[0]).toBe("topic → main · +3 -0 on branch · +0 -0 uncommitted");
  expect(lines[1]).toBe("");
  expect(lines).toHaveLength(4);
  expect(lines[2]).toContain("add feature    here");
  expect(lines[2]).toContain("topic");
  expect(lines[3]).toContain("base");
  expect(text).toMatch(/\x1b\[[0-9;]*m/);
  expect(text.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  expect(git(topic, "status", "--porcelain")).toBe("");

  expect((await gitLog(context, row(topic, { branch: null }))).split("\n")[0]).toBe("(detached)");
  await expect(gitLog(context, row(join(root, "missing\x1b[2J"), { branch: "x" }))).rejects.toThrow(
    `Cannot read the Git log of ${join(root, "missing")}`,
  );
  await expect(gitLog(context, row(topic, { host: "lost" }))).rejects.toThrow('No multiplexer is configured for host "lost"');
});
