import { normalizeGitPath, parseRemoteProject, parseWorktreeList } from "./git.mjs";
import { isLaneRecord } from "./lanes.mjs";

export const SCAN_TIMEOUT_MS = 20_000;

function scanOnHost({ cwd, isLocal, projects, roots, maybe = [], forgotten, windows, defaults, overrides }) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const settings = new Map(overrides);
  const entries = new Map();
  const warnings = [];
  const env = {
    ...process.env,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };

  function git(dir, ...args) {
    return spawnSync("git", ["-C", dir, ...args], {
      env, encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
  }

  function key(dir) {
    let name = normalizeGitPath(dir);
    try {
      name = normalizeGitPath(fs.realpathSync.native(name));
    } catch {}
    return windows ? name.toLowerCase() : name;
  }

  const forgottenKeys = new Set(forgotten.map(([dir, project, handle]) =>
    [key(dir), project, handle].join("\0")
  ));

  if (projects) {
    try {
      for (const dir of fs.readdirSync(projects, { withFileTypes: true })) {
        const repo = path.join(projects, dir.name);
        if (dir.isDirectory() && fs.existsSync(path.join(repo, ".git"))) roots.push(repo);
      }
    } catch (err) {
      if (err.code !== "ENOENT") warnings.push(err.message);
    }
  }

  function mergeTarget(repo, mainBranch) {
    const local = "refs/heads/";
    const remote = "refs/remotes/origin/";
    const refs = git(repo, "for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix) %(symref)", local, remote);
    if (refs.status !== 0) {
      warnings.push("Cannot list refs in " + repo);
      return {};
    }
    const tips = new Map();
    const times = new Map();
    let symbolic;
    for (const line of refs.stdout.trim().split("\n")) {
      const [ref, tip, seconds, symref] = line.trim().split(" ");
      tips.set(ref, tip);
      if (/^\d+$/.test(seconds)) times.set(tip, Number(seconds));
      if (ref === remote + "HEAD") symbolic = symref;
    }
    const fallback = [local + "main", local + "master", remote + "main", remote + "master"];
    const ref = mainBranch || symbolic || fallback.find(name => tips.has(name));
    if (!ref) return { times };
    const base = ref.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, "");
    const localTip = tips.get(local + base);
    const remoteTip = tips.get(remote + base);
    const preferLocal = (cwd || isLocal) && !/^(?:refs\/remotes\/)?origin\//.test(mainBranch);
    return { base, target: preferLocal ? localTip ?? remoteTip : remoteTip ?? localTip, times };
  }

  function inspect(wt) {
    const dir = wt.path;
    let lane = null;
    let kept = false;
    let corrupt = false;
    const admin = git(dir, "rev-parse", "--absolute-git-dir");
    if (admin.status !== 0) {
      warnings.push("Cannot read Git directory for " + dir);
      corrupt = true;
    } else {
      const gitDir = admin.stdout.trim();
      kept = fs.existsSync(path.join(gitDir, "lane-keep"));
      try {
        const record = JSON.parse(fs.readFileSync(path.join(gitDir, "lane.json"), "utf8"));
        if (!isLaneRecord(record)) throw new Error("invalid lane record");
        lane = record;
        if (lane.session !== null && (typeof lane.session !== "string" || !lane.session)) {
          warnings.push("Invalid lane session for " + dir);
          corrupt = true;
        }
      } catch (err) {
        if (err.code !== "ENOENT") {
          warnings.push("Cannot read lane.json for " + dir);
          corrupt = true;
        }
      }
    }

    const status = git(dir, "status", "--porcelain=v1", "-z", "--untracked-files=normal");
    const clean = status.status === 0 ? status.stdout === "" : null;
    if (clean === null) warnings.push("Cannot check changes in " + dir);
    const forgottenHere = lane && forgottenKeys.has([key(dir), lane.project, lane.handle].join("\0"));
    return { lane, forgotten: Boolean(forgottenHere), kept, corrupt, clean };
  }

  function inspectTip(repo, head, target, tipTime = null) {
    let merged = null;
    if (!head || /^0+$/.test(head)) return { tipTime, merged };
    if (tipTime === null) {
      const log = git(repo, "log", "-1", "--format=%ct", head, "--");
      if (log.status === 0 && /^\d+$/.test(log.stdout.trim())) tipTime = Number(log.stdout);
      else warnings.push("Cannot read tip " + head + " in " + repo);
    }
    if (target) {
      const check = git(repo, "merge-base", "--is-ancestor", head, target);
      if (check.status === 0) merged = "merged";
      else if (check.status === 1) merged = "unmerged";
      else warnings.push("Cannot check merge for " + head + " in " + repo);
    }
    return { tipTime, merged };
  }

  const optional = new Set(maybe);
  for (const repo of new Set([...(cwd ? [cwd] : []), ...roots, ...maybe])) {
    if (!repo || entries.has(key(repo)) || !fs.existsSync(repo)) continue;
    const args = ["worktree", "list", "--porcelain"];
    let list = git(repo, ...args, "-z");
    const legacy = list.status === 129;
    if (legacy) list = git(repo, ...args);
    if (list.status !== 0) {
      if ((repo !== cwd && !optional.has(repo)) || !list.stderr?.includes("not a git repository")) {
        const reason = list.stderr?.includes("dubious ownership") ? " (Git ownership check failed)" : "";
        warnings.push("Cannot list worktrees in " + repo + reason);
      }
      continue;
    }
    const trees = parseWorktreeList(list.stdout, legacy);
    if (!trees.length || entries.has(key(trees[0].path))) continue;
    const origin = parseRemoteProject(git(repo, "config", "--get", "remote.origin.url").stdout);
    const main = trees[0];
    let name = path.basename(main.path);
    if (main.bare) name = name.startsWith(".") ? path.basename(path.dirname(main.path)) : name.replace(/\.git$/, "");
    const project = origin ? origin.owner + "/" + origin.name : name;
    const { mainBranch, minAgeSecs } = settings.get(project) ?? defaults;

    const { base, target, times } = mergeTarget(repo, mainBranch);
    const commits = new Map();
    for (const wt of trees) {
      const id = key(wt.path);
      if (wt.bare || wt.prunable || entries.has(id)) continue;
      if (!commits.has(wt.head)) commits.set(wt.head, inspectTip(repo, wt.head, target, times?.get(wt.head)));
      entries.set(id, {
        path: wt.path, mainPath: main.path, branch: wt.branch, main: wt.isMain, isDefaultBranch: wt.branch === base,
        project, minAgeSecs, ...inspect(wt), ...commits.get(wt.head),
      });
    }
  }
  return { entries: [...entries.values()], warnings };
}

const HOST_SCRIPT = `
${normalizeGitPath}
${parseWorktreeList}
${parseRemoteProject}
${isLaneRecord}
process.stdout.write(JSON.stringify((${scanOnHost})(JSON.parse(process.argv[1]))));
`;

/**
 * @param {import("./types.mjs").Io} io
 * @param {object} input
 * @returns {Promise<ReturnType<typeof scanOnHost>>}
 */
export async function scanDashboard(io, input) {
  const payload = JSON.stringify({ ...input, windows: io.os === "windows" });
  const result = await io.exec(["node", "-e", HOST_SCRIPT, "--", payload], { timeoutMs: SCAN_TIMEOUT_MS });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Git scan failed");
  return JSON.parse(result.stdout);
}
