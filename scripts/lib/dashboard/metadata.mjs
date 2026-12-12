/**
 * Git and GitHub metadata for dashboard rows.
 *
 * Git facts come from one read-only node script per host. GitHub facts come from one
 * `gh api graphql` call per repository, run on the controller. Nothing here fetches,
 * writes refs or takes Git locks.
 *
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").Io} Io
 * @typedef {"pending" | "pass" | "fail" | null} Checks
 * @typedef {object} GitStats
 * @property {number} added
 * @property {number} deleted
 * @property {number} branchAdded
 * @property {number} branchDeleted
 * @property {boolean} gone the branch tracks an upstream that no longer exists
 * @property {boolean} upstream the branch tracks an upstream, gone or not
 * @property {boolean} trunk the branch is the base or the remote default branch
 *
 * `outdated` is set when the branch holds commits the pull request lacks, or may hold them.
 * @typedef {{ number: number, title: string, url: string, state: "OPEN" | "CLOSED" | "MERGED", checks: Checks, issues: string, outdated?: true }} PullRequest
 * @typedef {GitStats & { base: string | null, origin: string | null, head: string | null, merged: boolean | null }} HostDetail
 * @typedef {{ host: string, owner: string, name: string }} Repo
 * @typedef {{ prs: Map<string, PullRequest>, heads: Map<string, string>, checks: Map<string, Checks>, branches: Set<string>, at: number, failedAt: number }} RepoEntry
 * @typedef {{ repos: Map<string, RepoEntry>, pending: Map<string, Promise<void>>, contained: Map<string, boolean>, missingAt: number }} Cache
 */

export const GIT_TIMEOUT_MS = 15_000;
export const GH_TIMEOUT_MS = 10_000;
export const GH_CONCURRENCY = 4;
export const GH_FRESH_MS = 30_000;
export const GH_RETRY_MS = 120_000;
const MAX_BRANCHES = 50;
const LOG_COMMITS = 100;
const MAX_CONTAINED = 1000;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;
const MUXES = ["rex", "tuios", "herdr", "tmux"];

/** @type {WeakMap<object, Cache>} */
const caches = new WeakMap();

/**
 * Runs on the host that owns the worktrees. It must stay self-contained: it is sent as source text.
 *
 * @param {{ rows: Array<{ path: string, branch: string | null, bases: string[] }> }} input
 * @returns {Promise<Array<HostDetail | null>>}
 */
async function inspectOnHost({ rows }) {
  const { execFile } = require("node:child_process");
  const env = {
    ...process.env,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  const local = "refs/heads/";
  const remotes = "refs/remotes/";
  const origin = remotes + "origin/";

  function git(dir, ...args) {
    return new Promise((resolve) => {
      execFile(
        "git",
        ["-c", "core.fsmonitor=false", "-C", dir, ...args],
        { env, encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => resolve(err ? null : stdout),
      );
    });
  }

  async function numstat(dir, ...revs) {
    const out = await git(dir, "diff", "--numstat", "--no-ext-diff", "--no-textconv", ...revs, "--");
    let added = 0;
    let deleted = 0;
    for (const line of (out ?? "").split("\n")) {
      const [plus, minus] = line.split("\t");
      if (/^\d+$/.test(plus)) added += Number(plus);
      if (/^\d+$/.test(minus)) deleted += Number(minus);
    }
    return [added, deleted];
  }

  async function inspect({ path, branch, bases }) {
    const own = branch ? local + branch : null;
    const refsOf = (name) => [local + name, remotes + name, origin + name];
    const patterns = [origin + "HEAD", ...[...bases, "main", "master"].flatMap(refsOf)];
    if (own) patterns.push(own);
    const format = "--format=%(refname)%09%(objectname)%09%(symref)%09%(upstream:track)%09%(upstream)";
    const tips = new Map();
    let head = "";
    let gone = false;
    let upstream = false;
    async function list(refs) {
      const listed = await git(path, "for-each-ref", format, ...refs);
      for (const line of (listed ?? "").split("\n")) {
        const [ref, tip, symref, track, tracked] = line.split("\t");
        if (!tip) continue;
        tips.set(ref, tip);
        if (ref === origin + "HEAD" && symref.startsWith(origin)) head = symref.slice(origin.length);
        if (ref === own) {
          gone = track.includes("gone");
          upstream = Boolean(tracked);
        }
      }
      return listed !== null;
    }
    if (!await list(patterns)) return null;
    // The remote default branch is only known now, and may be none of the names listed above.
    if (head && !patterns.includes(origin + head)) await list(refsOf(head));

    const names = [...bases, head, "main", "master"];
    const base = names.find((name) => name && refsOf(name).some((ref) => tips.has(ref))) ?? null;
    const targets = base ? refsOf(base).filter((ref) => ref !== own && tips.has(ref)).map((ref) => tips.get(ref)) : [];

    const [wip, fork, url] = await Promise.all([
      numstat(path, "HEAD"),
      targets.length ? git(path, "merge-base", "HEAD", ...new Set(targets)) : null,
      git(path, "config", "--get", "remote.origin.url"),
    ]);
    const ahead = fork ? await numstat(path, fork.trim(), "HEAD") : [0, 0];
    const tip = own ? tips.get(own) ?? null : null;
    return {
      added: wip[0], deleted: wip[1], branchAdded: ahead[0], branchDeleted: ahead[1],
      gone, upstream, trunk: branch !== null && (branch === base || branch === head),
      base, origin: url ? url.trim() : null, head: tip,
      // The fork point is the tip exactly when a base ref already holds every commit of the branch.
      merged: fork && tip ? fork.trim() === tip : null,
    };
  }

  const results = new Array(rows.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const idx = next++;
      try {
        results[idx] = await inspect(rows[idx]);
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return results;
}

/**
 * Runs on the host that owns the worktrees. It must stay self-contained: it is sent as source text.
 *
 * @param {{ rows: Array<{ path: string, head: string, tip: string }> }} input
 * @returns {Promise<boolean[]>} whether `tip` holds every commit of `head`; false when Git cannot say
 */
function containsOnHost({ rows }) {
  const { execFile } = require("node:child_process");
  const env = {
    ...process.env,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  return Promise.all(rows.map(({ path, head, tip }) => new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-C", path, "merge-base", "--is-ancestor", head, tip],
      { env, timeout: 5000, windowsHide: true },
      (err) => resolve(!err),
    );
  })));
}

/** @param {Function} run */
const scriptOf = (run) => `(${run})(JSON.parse(process.argv[1])).then(r=>process.stdout.write(JSON.stringify(r)));`;
const HOST_SCRIPT = scriptOf(inspectOnHost);
const CONTAINS_SCRIPT = scriptOf(containsOnHost);

const ESCAPES = /\x1b\[[0-9;:?<=>]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[^[\]\n]?/g;
const CONTROLS = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE = new RegExp(`${ESCAPES.source}|${CONTROLS.source}`, "g");

/**
 * @param {unknown} value
 * @returns {string} one line of plain text
 */
function plain(value) {
  if (typeof value !== "string") return "";
  return value.replace(ESCAPES, "").replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
}

/**
 * @param {string} text
 * @returns {string} text whose only escape sequences are colors
 */
function colored(text) {
  return text.replace(UNSAFE, (seq) => (/^\x1b\[[0-9;]*m$/.test(seq) ? seq : seq === "\t" ? "    " : ""));
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} run
 */
async function pool(items, limit, run) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {Array<string | null | undefined>} muxes preferred multiplexers, best first
 * @returns {Promise<Io>}
 */
async function ioOf(context, host, muxes) {
  if (host === "local") return context.local;
  let mux = muxes.find((id) => typeof id === "string" && id);
  if (!mux) {
    const entry = (await context.config()).hosts?.[host];
    mux = MUXES.find((id) => entry?.[id]);
  }
  if (!mux) throw new Error(`No multiplexer is configured for host "${host}"`);
  return context.ioFor(host, mux);
}

/**
 * @param {any} row
 * @param {Record<string, string> | undefined} baseByProject
 * @returns {string[]} base branch candidates, best first
 */
function basesOf(row, baseByProject) {
  const custom = baseByProject && Object.hasOwn(baseByProject, row.project) ? baseByProject[row.project] : null;
  const names = [custom, row.lane?.base, row.base].filter((name) => typeof name === "string" && name.trim());
  return [...new Set(names.map((name) => name.trim()))];
}

/**
 * Run a host script over the rows of one host.
 *
 * @param {Context} context
 * @param {string} host
 * @param {any[]} rows
 * @param {string | undefined} mux
 * @param {string} script
 * @param {object[]} inputs one script input per row
 * @returns {Promise<any[] | null>} one answer per row, or null when the host gave none
 */
async function runOnHost(context, host, rows, mux, script, inputs) {
  try {
    const io = await ioOf(context, host, [mux, ...rows.map((row) => row.mux), ...rows.map((row) => row.lane?.mux)]);
    const payload = JSON.stringify({ rows: inputs });
    const result = await io.exec(["node", "-e", script, "--", payload], { timeoutMs: GIT_TIMEOUT_MS });
    const answers = result.code === 0 ? JSON.parse(result.stdout) : null;
    if (Array.isArray(answers) && answers.length === rows.length) return answers;
  } catch {}
  return null;
}

/**
 * @param {Context} context
 * @param {string} host
 * @param {any[]} rows
 * @param {string | undefined} mux
 * @param {Record<string, string> | undefined} baseByProject
 * @returns {Promise<Array<HostDetail | null>>}
 */
async function inspectHost(context, host, rows, mux, baseByProject) {
  const inputs = rows.map((row) => ({
    path: row.path,
    branch: typeof row.branch === "string" ? row.branch : null,
    bases: basesOf(row, baseByProject),
  }));
  return (await runOnHost(context, host, rows, mux, HOST_SCRIPT, inputs)) ?? rows.map(() => null);
}

/**
 * Find the rows whose branch holds commits its pull request lacks: a branch name used again
 * after its pull request closed, or work added since. A row counts as outdated until the host
 * shows that the pull request head holds the branch tip.
 *
 * @param {Context} context
 * @param {Cache} cache
 * @param {any[]} rows
 * @param {Array<HostDetail | null>} details
 * @param {Array<string | null>} tips head commit of each row's pull request, when known
 * @param {string | undefined} mux
 * @returns {Promise<boolean[]>}
 */
async function findOutdated(context, cache, rows, details, tips, mux) {
  const outdated = rows.map(() => false);
  const keyOf = (idx) => [rows[idx].host, rows[idx].path, details[idx].head, tips[idx]].join("\0");
  /** @type {Map<string, number[]>} */
  const asked = new Map();
  rows.forEach((row, idx) => {
    const head = details[idx]?.head;
    if (!tips[idx] || typeof head !== "string" || !OBJECT_ID.test(head) || head === tips[idx]) return;
    const contained = cache.contained.get(keyOf(idx));
    outdated[idx] = contained !== true;
    if (contained !== undefined) return;
    if (!asked.has(row.host)) asked.set(row.host, []);
    asked.get(row.host).push(idx);
  });
  if (cache.contained.size > MAX_CONTAINED) cache.contained.clear();
  await Promise.all([...asked].map(async ([host, indexes]) => {
    const inputs = indexes.map((idx) => ({ path: rows[idx].path, head: details[idx].head, tip: tips[idx] }));
    const found = await runOnHost(context, host, indexes.map((idx) => rows[idx]), mux, CONTAINS_SCRIPT, inputs);
    found?.forEach((contained, at) => {
      cache.contained.set(keyOf(indexes[at]), contained === true);
      outdated[indexes[at]] = contained !== true;
    });
  }));
  return outdated;
}

/**
 * @param {unknown} url Git remote URL. May hold credentials, so it never leaves this module.
 * @returns {Repo | null}
 */
function repoOf(url) {
  if (typeof url !== "string") return null;
  const text = url.trim();
  let host;
  let path;
  if (/^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]{2,}):([^/].*)$/.exec(text);
    if (!scp) return null;
    [, host, path] = scp;
  }
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").split("/");
  const safe = /^[A-Za-z0-9_.-]+$/;
  if (parts.length !== 2 || !parts.every((part) => safe.test(part)) || !/^[A-Za-z0-9.-]+$/.test(host)) return null;
  return { host: host.toLowerCase(), owner: parts[0], name: parts[1] };
}

/**
 * @param {unknown} rollup
 * @returns {Checks}
 */
function checksOf(rollup) {
  const state = rollup && typeof rollup === "object" ? /** @type {any} */ (rollup).state : null;
  if (state === "SUCCESS") return "pass";
  if (state === "FAILURE" || state === "ERROR") return "fail";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  return null;
}

/**
 * @param {any} node
 * @param {Repo} repo
 * @returns {PullRequest | null}
 */
function pullRequestOf(node, repo) {
  if (!node || !Number.isSafeInteger(node.number) || !["OPEN", "CLOSED", "MERGED"].includes(node.state)) return null;
  const own = `${repo.owner}/${repo.name}`.toLowerCase();
  const issues = [];
  for (const issue of node.closingIssuesReferences?.nodes ?? []) {
    if (!Number.isSafeInteger(issue?.number)) continue;
    const from = plain(issue.repository?.nameWithOwner);
    issues.push(`${from && from.toLowerCase() !== own ? from : ""}#${issue.number}`);
  }
  const url = plain(node.url);
  return {
    number: node.number,
    title: plain(node.title),
    url: /^https:\/\/\S+$/.test(url) ? url : "",
    state: node.state,
    checks: checksOf(node.commits?.nodes?.[0]?.commit?.statusCheckRollup),
    issues: issues.join(" "),
  };
}

/**
 * @param {string[]} branches
 * @returns {string} Branch names travel as variables, never inside the query text.
 */
function queryFor(branches) {
  const vars = branches.map((_, idx) => `,$b${idx}:String!`).join("");
  const refs = branches
    .map((_, idx) => `b${idx}:ref(qualifiedName:$b${idx}){target{...on Commit{statusCheckRollup{state}}}}`)
    .join(" ");
  return `query($owner:String!,$name:String!${vars}){repository(owner:$owner,name:$name){` +
    "pullRequests(first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{" +
    "number title url state headRefName headRefOid isCrossRepository " +
    "commits(last:1){nodes{commit{statusCheckRollup{state}}}} " +
    "closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}} " +
    `${refs}}}`;
}

/**
 * @param {Context} context
 * @param {Cache} cache
 * @param {Repo} repo
 * @param {string[]} branches
 * @returns {Promise<{ prs: Map<string, PullRequest>, heads: Map<string, string>, checks: Map<string, Checks> }>}
 */
async function fetchRepo(context, cache, repo, branches) {
  const argv = [
    "gh", "api", "graphql", "--hostname", repo.host,
    "-f", `query=${queryFor(branches)}`, "-f", `owner=${repo.owner}`, "-f", `name=${repo.name}`,
    ...branches.flatMap((branch, idx) => ["-f", `b${idx}=refs/heads/${branch}`]),
  ];
  let result;
  try {
    result = await context.local.exec(argv, {
      timeoutMs: GH_TIMEOUT_MS,
      env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
    });
  } catch (err) {
    if (/\benoent\b|not found|not recognized/i.test(String(err?.message))) cache.missingAt = context.now().getTime();
    throw err;
  }
  if (result.code === 127 || result.code === 9009) cache.missingAt = context.now().getTime();
  if (result.code !== 0) throw new Error("GitHub metadata is unavailable");
  const data = JSON.parse(result.stdout)?.data?.repository;
  if (!data || typeof data !== "object") throw new Error("GitHub metadata is unavailable");

  /** @type {Map<string, PullRequest>} */
  const prs = new Map();
  /** @type {Map<string, string>} */
  const heads = new Map();
  for (const node of data.pullRequests?.nodes ?? []) {
    const head = node?.headRefName;
    if (typeof head !== "string" || node.isCrossRepository === true) continue;
    const pr = pullRequestOf(node, repo);
    // Newest first: an open pull request wins, then the most recently updated one.
    if (!pr || (prs.has(head) && !(pr.state === "OPEN" && prs.get(head).state !== "OPEN"))) continue;
    prs.set(head, pr);
    if (typeof node.headRefOid === "string" && OBJECT_ID.test(node.headRefOid)) heads.set(head, node.headRefOid);
    else heads.delete(head);
  }
  /** @type {Map<string, Checks>} */
  const checks = new Map();
  branches.forEach((branch, idx) => checks.set(branch, checksOf(data[`b${idx}`]?.target?.statusCheckRollup)));
  return { prs, heads, checks };
}

/**
 * Refresh one repository's entry unless it is fresh or failed recently. Stale facts outlive failures.
 *
 * @param {Context} context
 * @param {Cache} cache
 * @param {string} key
 * @param {Repo} repo
 * @param {Set<string>} wanted
 */
async function refreshRepo(context, cache, key, repo, wanted) {
  const now = context.now().getTime();
  const entry = cache.repos.get(key);
  if (now - cache.missingAt < GH_RETRY_MS) return;
  // Branches past the limit are never asked for, so they must not make a fresh entry look stale.
  const branches = [...wanted].slice(0, MAX_BRANCHES);
  if (entry) {
    if (now - entry.failedAt < GH_RETRY_MS) return;
    const covered = branches.every((branch) => entry.branches.has(branch));
    if (covered && now - entry.at < GH_FRESH_MS) return;
  }
  const running = cache.pending.get(key);
  if (running) return running;

  const task = fetchRepo(context, cache, repo, branches)
    .then(({ prs, heads, checks }) => {
      cache.repos.set(key, { prs, heads, checks, branches: new Set(branches), at: now, failedAt: -Infinity });
    })
    .catch(() => {
      const kept = entry ??
        { prs: new Map(), heads: new Map(), checks: new Map(), branches: new Set(), at: -Infinity, failedAt: now };
      kept.failedAt = now;
      cache.repos.set(key, kept);
    })
    .finally(() => cache.pending.delete(key));
  cache.pending.set(key, task);
  return task;
}

/**
 * Fill `git`, `base`, `merged`, `pr` and `checks` on dashboard rows.
 *
 * `merged` is judged against `base`, so a base chosen for the project decides it.
 * `checks` repeats `pr.checks`, or carries the checks of the pushed branch when it has no pull request.
 * A fact that cannot be read keeps the value the row came in with.
 *
 * @template {Record<string, any>} Row
 * @param {Context} context
 * @param {Row[]} rows
 * @param {string} [mux] multiplexer used to reach other hosts
 * @param {Record<string, string>} [baseByProject] base branch chosen per project
 * @returns {Promise<Row[]>} new rows in the same order
 */
export async function enrich(context, rows, mux, baseByProject) {
  /** @type {Map<string, number[]>} */
  const byHost = new Map();
  rows.forEach((row, idx) => {
    if (!byHost.has(row.host)) byHost.set(row.host, []);
    byHost.get(row.host).push(idx);
  });
  /** @type {Array<HostDetail | null>} */
  const details = new Array(rows.length).fill(null);
  await Promise.all([...byHost].map(async ([host, indexes]) => {
    const found = await inspectHost(context, host, indexes.map((idx) => rows[idx]), mux, baseByProject);
    indexes.forEach((idx, at) => { details[idx] = found[at]; });
  }));

  let cache = caches.get(context);
  if (!cache) {
    caches.set(context, cache = { repos: new Map(), pending: new Map(), contained: new Map(), missingAt: -Infinity });
  }
  /** @type {Map<string, { repo: Repo, branches: Set<string> }>} */
  const repos = new Map();
  const keys = rows.map((row, idx) => {
    const repo = repoOf(details[idx] ? details[idx].origin : `https://github.com/${row.project}`);
    if (!repo || typeof row.branch !== "string" || !row.branch) return null;
    const key = `${repo.host}/${repo.owner}/${repo.name}`.toLowerCase();
    if (!repos.has(key)) repos.set(key, { repo, branches: new Set() });
    repos.get(key).branches.add(row.branch);
    return key;
  });
  await pool([...repos], GH_CONCURRENCY, ([key, { repo, branches }]) => refreshRepo(context, cache, key, repo, branches));

  const pulls = rows.map((row, idx) => {
    const entry = keys[idx] ? cache.repos.get(keys[idx]) : undefined;
    const known = entry && (entry.at > -Infinity) && (entry.prs.has(row.branch) || entry.branches.has(row.branch));
    const pr = known ? entry.prs.get(row.branch) ?? null : row.pr ?? null;
    const checks = known ? (pr ? pr.checks : entry.checks.get(row.branch) ?? null) : row.checks ?? pr?.checks ?? null;
    return { pr, checks, tip: known && pr ? entry.heads.get(row.branch) ?? null : null };
  });
  const outdated = await findOutdated(context, cache, rows, details, pulls.map(({ tip }) => tip), mux);

  return rows.map((row, idx) => {
    const detail = details[idx];
    const { pr, checks } = pulls[idx];
    const merged = typeof detail?.merged !== "boolean"
      ? row.merged
      : detail.merged ? "merged" : row.merged === "squash-merged" ? row.merged : "unmerged";
    return {
      ...row,
      git: detail
        ? {
          head: detail.head, added: detail.added, deleted: detail.deleted,
          branchAdded: detail.branchAdded, branchDeleted: detail.branchDeleted, gone: detail.gone,
          upstream: detail.upstream === true, trunk: detail.trunk === true,
        }
        : row.git ?? null,
      base: plain(detail?.base ?? basesOf(row, baseByProject)[0]) || null,
      merged: merged ?? null,
      pr: outdated[idx] ? { ...pr, outdated: true } : pr,
      checks,
    };
  });
}

/**
 * @param {Record<string, any>} row
 * @returns {string}
 */
function summary(row) {
  const parts = [`${plain(row.branch) || "(detached)"}${row.base ? ` → ${plain(row.base)}` : ""}`];
  if (row.git) {
    parts.push(`+${row.git.branchAdded} -${row.git.branchDeleted} on branch`);
    parts.push(`+${row.git.added} -${row.git.deleted} uncommitted`);
    if (row.git.gone) parts.push("upstream gone");
  }
  return parts.join(" · ");
}

/**
 * Git details and recent history of a worktree, for the preview pane.
 *
 * @param {Context} context
 * @param {Record<string, any>} row
 * @param {string} [mux] multiplexer used to reach other hosts
 * @returns {Promise<string>} lines joined by newlines; the only escape sequences are colors
 */
export async function gitLog(context, row, mux) {
  const io = await ioOf(context, row.host, [mux, row.mux, row.lane?.mux]);
  const result = await io.exec([
    "git", "--no-optional-locks", "-c", "log.showSignature=false", "-c", "core.fsmonitor=false", "-C", row.path,
    "log", "--graph", "--color=always", "--decorate=short", `--max-count=${LOG_COMMITS}`,
    "--format=%C(auto)%h%d%C(reset) %s %C(dim)(%cr)%C(reset)", "HEAD", "--",
  ], { timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) throw new Error(`Cannot read the Git log of ${plain(row.path)}`);
  return `${summary(row)}\n\n${colored(result.stdout).trimEnd()}`;
}
