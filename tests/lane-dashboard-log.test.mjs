import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultContext } from "../scripts/lib/context.mjs";
import { gitLog } from "../scripts/lib/dashboard/metadata.mjs";
import { render } from "../scripts/lib/dashboard/render.mjs";

const SGR = /\x1b\[[0-9;]*m/g;
const ROW = { id: "local:x", host: "local", project: "p", handle: "x", path: "/work/x", branch: "x", merged: "unmerged", record: "lane" };
let root, context;

function gitEnv() {
  return {
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_GLOBAL: join(root, "empty"), GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...gitEnv() } });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane log ")));
  context = defaultContext({ cwd: root, dirs: { config: join(root, "config"), state: join(root, "state") } });
  const real = context.local.exec;
  context.local.exec = (argv, opts) => real(argv, { ...opts, env: { ...opts?.env, ...gitEnv() } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function draw(preview) {
  return render(
    { config: {}, tab: "worktrees", sort: "priority", worktreeSort: "natural", previewSize: 60, theme: "default",
      project: null, filter: "", mode: "normal", rows: [ROW], index: 0, previewScroll: 0, preview, message: "",
      loading: false, dialog: null, diff: null, spinner: 0 },
    140, 30,
  ).lines;
}

/** The first drawn line holding `text`, with the SGR sequence in force where it starts. */
function styled(lines, text) {
  const line = lines.find((candidate) => candidate.replace(SGR, "").includes(text));
  expect(line).toBeDefined();
  let style = "", plain = "";
  const styles = [];
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b")) style = part;
    else {
      for (let i = 0; i < part.length; i += 1) styles.push(style);
      plain += part;
    }
  }
  return styles[plain.indexOf(text)];
}

test("the Git Log panel keeps the graph and colors of real git output", async () => {
  git("init", "-q", "-b", "main");
  await writeFile(join(root, "a"), "a\n");
  git("add", "a");
  git("commit", "-q", "-m", "first");
  git("checkout", "-q", "-b", "topic");
  git("commit", "-q", "--allow-empty", "-m", "on topic");
  git("checkout", "-q", "main");
  git("commit", "-q", "--allow-empty", "-m", "on main");
  git("merge", "-q", "--no-ff", "-m", "merge topic", "topic");

  const text = await gitLog(context, { host: "local", path: root, branch: "main" });
  const lines = draw(text);
  const plain = lines.join("\n").replace(SGR, "");

  expect(plain).toContain("(HEAD -> main) merge topic");
  expect(plain).toContain("|\\");
  expect(plain).not.toContain("[33m");
  const hash = git("rev-parse", "--short", "HEAD").trim();
  expect(styled(lines, hash)).not.toBe(styled(lines, "merge topic"));
  expect(styled(lines, "HEAD")).not.toBe(styled(lines, "merge topic"));
  expect(styled(lines, "main)")).not.toBe(styled(lines, "HEAD"));
});

test("controls other than colors never reach the terminal", () => {
  const out = draw("\x1b[31mred\x1b[m\x1b[2J\x1b]0;title\x07\rend").join("\n");
  expect(out.replace(SGR, "")).toContain("redend");
  expect(out.replace(SGR, "")).not.toMatch(/[\x1b\r\x07]|title/);
});

test("tab separated log lines still draw as columns", () => {
  const lines = draw("7f0a81a\t14 seconds ago\tinit");
  expect(lines.join("\n").replace(SGR, "")).toContain("7f0a81a  14 seconds ago  init");
  expect(styled(lines, "7f0a81a")).not.toBe(styled(lines, "init"));
});
