import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { diffEvent, loadDiff } from "../scripts/lib/dashboard/diff.mjs";
import { displayColored, displayLine, parseDiff, splitHunk, unquotePath } from "../scripts/lib/dashboard/diff-parse.mjs";

const FAKE_DELTA = `#!/usr/bin/env node
if (process.env.FAKE_DELTA !== "on") process.exit(1);
let input = "";
process.stdin.on("data", chunk => { input += chunk; }).on("end", () => {
  const lines = input.split("\\n");
  lines.pop();
  process.stdout.write(lines.map(line => "\\x1b[32m" + line + "\\x1b[0K\\x1b]8;;http://evil\\x1b\\\\\\x1b[2J\\n").join(""));
});
`;

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const WINDOWS = process.platform === "win32";

let root;
let bin;
let scratch;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lane-diff-test-"));
  bin = join(root, "bin");
  scratch = join(root, "tmp");
  mkdirSync(bin);
  mkdirSync(scratch);
  writeFileSync(join(bin, "delta"), FAKE_DELTA);
  chmodSync(join(bin, "delta"), 0o755);
  if (WINDOWS) {
    const script = join(bin, "delta.js");
    writeFileSync(script, FAKE_DELTA);
    execFileSync(process.execPath, ["build", script, "--compile", "--outfile", join(bin, "delta.exe")]);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** @param {"on" | "off"} delta */
function env(delta = "off") {
  // Windows spells the variable `Path`; a second `PATH` beside it would not reliably win.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));
  return {
    ...inherited,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    GIT_CONFIG_GLOBAL: join(root, "no-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    FAKE_DELTA: delta,
  };
}

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: env() });
}

const numbered = (count, change = {}) =>
  Array.from({ length: count }, (_, index) => change[index + 1] ?? `line ${index + 1}`).join("\n") + "\n";

/** A repository with one commit on `main`, holding `files`. */
function repo(files = { "a.txt": numbered(40) }) {
  const dir = mkdtempSync(join(root, "repo-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "T");
  git(dir, "config", "core.autocrlf", "false");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

function setup(dir, delta = "off") {
  const context = defaultContext({ cwd: root, home: root, env: env(delta) });
  const row = { host: "local", path: dir, lane: null, mux: null, base: null };
  const press = (diff, key, pageSize = 10) =>
    diffEvent(context, row, "tmux", diff, { type: "key", key, raw: key }, pageSize, null);
  return { context, row, press, load: (mode, base) => loadDiff(context, row, "tmux", mode, base) };
}

const staged = dir => git(dir, "diff", "--cached").toString();
const indexed = (dir, name) => git(dir, "show", `:${name}`);

describe("WIP and review", () => {
  test("WIP shows staged, unstaged and untracked changes with file offsets", async () => {
    const dir = repo({ "a.txt": numbered(40), "b.txt": "one\n" });
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE", 30: "\tTHIRTY\x1b[2J" }));
    writeFileSync(join(dir, "b.txt"), "one\ntwo\n");
    git(dir, "add", "b.txt");
    writeFileSync(join(dir, "new file é.txt"), "fresh\n");
    const before = staged(dir);

    const diff = await setup(dir).load("wip");

    expect(diff.mode).toBe("wip");
    expect(diff.files.map(file => file.path)).toEqual(["a.txt", "b.txt", "new file é.txt"]);
    for (const file of diff.files) expect(diff.lines[file.line]).toStartWith("diff --git ");
    expect(diff.lines[diff.files[2].line]).toBe("diff --git a/new file é.txt b/new file é.txt");
    expect({ added: diff.added, deleted: diff.deleted }).toEqual({ added: 4, deleted: 2 });
    expect(diff.lines).toContain("+THREE");
    expect(diff.lines).toContain("+        THIRTY[2J");
    expect(diff.lines).toContain("+fresh");
    expect(diff.lines.filter(line => CONTROL.test(line))).toEqual([]);
    expect(diff.scroll).toBe(0);
    expect(staged(dir)).toBe(before);
  });

  test("empty diffs say so, and Tab toggles between WIP and review", async () => {
    const dir = repo();
    const { load, press } = setup(dir);
    const diff = await load("wip");
    expect(diff.lines).toEqual(["No uncommitted changes"]);
    expect(diff.files).toEqual([]);

    expect(await press(diff, "Tab")).toBeNull();
    expect(diff.mode).toBe("review");
    expect(diff.lines).toEqual(["No commits on this branch yet"]);

    git(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.txt"), numbered(40, { 2: "committed" }));
    git(dir, "commit", "-q", "-am", "work");
    writeFileSync(join(dir, "a.txt"), numbered(40, { 2: "committed", 9: "uncommitted" }));

    await press(diff, "Tab");
    expect(diff.mode).toBe("wip");
    expect(diff.lines).toContain("+uncommitted");
    expect(diff.lines).not.toContain("+committed");

    await press(diff, "Tab");
    expect(diff.mode).toBe("review");
    expect(diff.lines).toContain("+committed");
    expect(diff.lines).not.toContain("+uncommitted");
    expect({ added: diff.added, deleted: diff.deleted }).toEqual({ added: 1, deleted: 1 });

    await press(diff, "a");
    expect(diff.mode).toBe("review");
  });

  test("review compares against the given base and rejects an unknown one", async () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "stack");
    writeFileSync(join(dir, "a.txt"), numbered(40, { 1: "stack" }));
    git(dir, "commit", "-q", "-am", "stack");
    git(dir, "checkout", "-q", "-b", "top");
    writeFileSync(join(dir, "a.txt"), numbered(40, { 1: "stack", 40: "top" }));
    git(dir, "commit", "-q", "-am", "top");
    const { load } = setup(dir);

    const diff = await load("review", "stack");
    expect(diff.base).toBe("stack");
    expect(diff.lines).toContain("+top");
    expect(diff.lines).not.toContain("+stack");
    await expect(load("review", "--output=/tmp/x")).rejects.toThrow('base branch "--output=/tmp/x" not found');
  });

  test("scrolling stays inside the diff", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 20: "x" }));
    const { load, press } = setup(dir);
    const diff = await load("wip");
    const last = diff.lines.length - 5;

    await press(diff, "k", 5);
    expect(diff.scroll).toBe(0);
    await press(diff, "j", 5);
    await press(diff, "Down", 5);
    expect(diff.scroll).toBe(2);
    await press(diff, "Ctrl+d", 5);
    expect(diff.scroll).toBe(7);
    await press(diff, "Ctrl+u", 5);
    await press(diff, "Up", 5);
    expect(diff.scroll).toBe(1);
    await press(diff, "End", 5);
    expect(diff.scroll).toBe(last);
    await press(diff, "PageDown", 5);
    await press(diff, "j", 5);
    expect(diff.scroll).toBe(last);
    await press(diff, "Home", 5);
    expect(diff.scroll).toBe(0);
    await press(diff, "End", 1000);
    expect(diff.scroll).toBe(0);
  });

  test("keys return effects for the runtime", async () => {
    const { load, press } = setup(repo());
    const diff = await load("wip");
    expect(await press(diff, "c")).toEqual({ type: "commit" });
    expect(await press(diff, "m")).toEqual({ type: "merge" });
    expect(await press(diff, ":")).toEqual({ type: "palette" });
    expect(await press(diff, "?")).toEqual({ type: "help" });
    expect(await press(diff, "q")).toEqual({ type: "closeDiff" });
    expect(await press(diff, "Esc")).toEqual({ type: "closeDiff" });
    expect(await press(diff, "Ctrl+c")).toEqual({ type: "quit" });
    expect(await press(diff, "z")).toBeNull();
  });
});

describe("patch mode", () => {
  test("offers only unstaged hunks, stages one exactly, and undoes it", async () => {
    const dir = repo({ "a.txt": numbered(40), "b.txt": "one\n" });
    writeFileSync(join(dir, "b.txt"), "one\ntwo\n");
    git(dir, "add", "b.txt");
    const preStaged = staged(dir);
    const worktree = numbered(40, { 3: "THREE", 30: "THIRTY" });
    writeFileSync(join(dir, "a.txt"), worktree);
    const { load, press } = setup(dir);

    const diff = await load("wip");
    await press(diff, "a");
    expect(diff).toMatchObject({ mode: "patch", hunkIndex: 0, hunkCount: 2, hunkState: "pending", added: 1, deleted: 1 });
    expect(diff.files).toEqual([{ path: "a.txt", line: 0 }]);
    expect(diff.lines[0]).toStartWith("@@ -1,6 +1,6 @@");
    expect(diff.lines).toContain("+THREE");
    expect(diff.lines).not.toContain("+THIRTY");

    await press(diff, "y");
    expect(diff).toMatchObject({ hunkIndex: 1, hunkCount: 2 });
    expect(diff.lines).toContain("+THIRTY");
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 3: "THREE" }));
    expect(indexed(dir, "b.txt").toString()).toBe("one\ntwo\n");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe(worktree);

    await press(diff, "k");
    expect(diff).toMatchObject({ hunkIndex: 0, hunkState: "staged" });
    await press(diff, "y");
    expect(diff.hunkIndex).toBe(1);
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 3: "THREE" }));

    await press(diff, "u");
    expect(diff).toMatchObject({ hunkIndex: 0, hunkState: "pending" });
    expect(staged(dir)).toBe(preStaged);
    await press(diff, "u");
    expect(staged(dir)).toBe(preStaged);

    await press(diff, "Tab");
    expect(diff.mode).toBe("patch");
    await press(diff, "q");
    expect(diff.mode).toBe("wip");
    expect(diff.hunkCount).toBeUndefined();
    expect(diff.files.map(file => file.path)).toEqual(["a.txt", "b.txt"]);
  });

  test("places a later hunk correctly after an earlier one moved its lines", async () => {
    const same = count => "x\n".repeat(count);
    const dir = repo({ "a.txt": same(40) });
    const worktree = `a\nb\nc\n${same(29)}y\n${same(10)}`;
    writeFileSync(join(dir, "a.txt"), worktree);
    const { load, press } = setup(dir);

    const diff = await load("patch");
    expect(diff.hunkCount).toBe(2);
    await press(diff, "j");
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(`${same(29)}y\n${same(10)}`);
    await press(diff, "u");
    await press(diff, "u");
    expect(staged(dir)).toBe("");

    await press(diff, "k");
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(`a\nb\nc\n${same(40)}`);
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(worktree);
    expect(diff.lines).toEqual(["No unstaged changes"]);
    expect(diff).toMatchObject({ hunkIndex: 0, hunkCount: 0 });

    await press(diff, "u");
    expect(indexed(dir, "a.txt").toString()).toBe(`a\nb\nc\n${same(40)}`);
    expect(diff).toMatchObject({ hunkIndex: 0, hunkCount: 1, hunkState: "pending" });
    await press(diff, "u");
    expect(staged(dir)).toBe("");
    expect(diff.hunkCount).toBe(2);
  });

  test("splits a hunk at the context between its changes", async () => {
    const dir = repo({ "a.txt": numbered(20) });
    const worktree = numbered(20, { 5: "FIVE", 8: "EIGHT" });
    writeFileSync(join(dir, "a.txt"), worktree);
    const { load, press } = setup(dir);

    const diff = await load("patch");
    expect(diff.hunkCount).toBe(1);
    await press(diff, "s");
    expect(diff).toMatchObject({ hunkIndex: 0, hunkCount: 2, added: 1, deleted: 1 });
    expect(diff.lines[0]).toStartWith("@@ -2,6 +2,6 @@");
    expect(diff.lines).toContain("+FIVE");
    expect(diff.lines).not.toContain("+EIGHT");
    await press(diff, "s");
    expect(diff.hunkCount).toBe(2);

    await press(diff, "Down");
    expect(diff.lines[0]).toStartWith("@@ -6,6 +6,6 @@");
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(20, { 8: "EIGHT" }));
    expect(diff.lines).toContain("+FIVE");
    expect(diff.hunkCount).toBe(1);
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(worktree);
  });

  test("stages the second piece after an insertion at line 1 is staged", async () => {
    const dir = repo({ "a.txt": "a\nb\nc\nd\n" });
    writeFileSync(join(dir, "a.txt"), "NEW\na\nb\nC\nd\n");
    const { load, press } = setup(dir);

    const diff = await load("patch");
    await press(diff, "s");
    expect(diff.hunkCount).toBe(2);
    await press(diff, "y");
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe("NEW\na\nb\nC\nd\n");
    await press(diff, "u");
    expect(indexed(dir, "a.txt").toString()).toBe("NEW\na\nb\nc\nd\n");
    await press(diff, "u");
    expect(staged(dir)).toBe("");
  });

  test("skipped hunks come back after the last hunk", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE", 30: "THIRTY" }));
    const { load, press } = setup(dir);

    const diff = await load("patch");
    await press(diff, "n");
    expect(diff.hunkIndex).toBe(1);
    await press(diff, "Up");
    expect(diff.hunkState).toBe("skipped");
    await press(diff, "j");
    await press(diff, "j");
    expect(diff.hunkIndex).toBe(1);
    await press(diff, "y");
    expect(diff).toMatchObject({ hunkIndex: 0, hunkCount: 1, hunkState: "pending" });
    expect(diff.lines).toContain("+THREE");
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 30: "THIRTY" }));
  });

  test("stages untracked and binary files as whole hunks", async () => {
    const binary = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    const dir = repo({ "a.txt": numbered(5) });
    writeFileSync(join(dir, "blob.bin"), binary);
    writeFileSync(join(dir, "empty.txt"), "");
    writeFileSync(join(dir, "new file é.txt"), "odd\n");
    const { load, press } = setup(dir);

    const diff = await load("patch");
    const seen = [];
    for (let index = 0; index < diff.hunkCount; index += 1) {
      seen.push(diff.files[0].path);
      if (index + 1 < diff.hunkCount) await press(diff, "j");
    }
    expect(seen).toEqual(["blob.bin", "empty.txt", "new file é.txt"]);
    expect(diff.lines).toContain("+odd");

    while (diff.hunkIndex > 0) await press(diff, "k");
    expect(diff.lines.at(-1)).toBe("Binary file");
    for (let count = 0; count < 3; count += 1) await press(diff, "y");
    expect(Buffer.compare(indexed(dir, "blob.bin"), binary)).toBe(0);
    expect(indexed(dir, "empty.txt").length).toBe(0);
    expect(indexed(dir, "new file é.txt").toString()).toBe("odd\n");
    expect(diff.lines).toEqual(["No unstaged changes"]);

    for (let count = 0; count < 3; count += 1) await press(diff, "u");
    expect(staged(dir)).toBe("");
  });

  // Windows has no executable bit to change and refuses a quote or a tab in a file name.
  test.skipIf(WINDOWS)("stages untracked, binary and mode-only changes as whole hunks", async () => {
    const binary = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    const dir = repo({ "a.txt": numbered(5), "tool.sh": "echo hi\n" });
    writeFileSync(join(dir, "blob.bin"), binary);
    writeFileSync(join(dir, "empty.txt"), "");
    writeFileSync(join(dir, 'we"ird\tname.txt'), "odd\n");
    chmodSync(join(dir, "tool.sh"), 0o755);
    writeFileSync(join(dir, "tool.sh"), "echo hi\necho bye\n");
    const { load, press } = setup(dir);

    const diff = await load("patch");
    const seen = [];
    for (let index = 0; index < diff.hunkCount; index += 1) {
      seen.push(diff.files[0].path);
      if (index + 1 < diff.hunkCount) await press(diff, "j");
    }
    expect(seen).toEqual(["tool.sh", "tool.sh", "blob.bin", "empty.txt", 'we"ird name.txt']);
    expect(diff.lines).toContain("+odd");

    while (diff.hunkIndex > 0) await press(diff, "k");
    expect(diff.lines).toEqual(["diff --git a/tool.sh b/tool.sh", "old mode 100644", "new mode 100755"]);
    await press(diff, "y");
    expect(staged(dir)).toBe("diff --git a/tool.sh b/tool.sh\nold mode 100644\nnew mode 100755\n");
    await press(diff, "n");
    expect(diff.lines.at(-1)).toBe("Binary file");
    await press(diff, "y");
    await press(diff, "y");
    await press(diff, "y");
    expect(Buffer.compare(indexed(dir, "blob.bin"), binary)).toBe(0);
    expect(indexed(dir, "empty.txt").length).toBe(0);
    expect(indexed(dir, 'we"ird\tname.txt').toString()).toBe("odd\n");
    expect(indexed(dir, "tool.sh").toString()).toBe("echo hi\n");
    expect(diff).toMatchObject({ hunkCount: 1, hunkIndex: 0 });

    for (let count = 0; count < 4; count += 1) await press(diff, "u");
    expect(staged(dir)).toBe("");
  });

  test("applies the raw bytes of a hunk, whatever its encoding", async () => {
    const base = Buffer.from("caf\xe9\r\nplain\r\nend\r\n", "latin1");
    const changed = Buffer.from("caf\xe9 cr\xe8me\r\nplain\r\nend\r\nno newline \xff", "latin1");
    const dir = repo({ "legacy.txt": base });
    writeFileSync(join(dir, "legacy.txt"), changed);
    const { load, press } = setup(dir);

    const diff = await load("patch");
    expect(diff.lines.filter(line => CONTROL.test(line))).toEqual([]);
    await press(diff, "y");
    expect(Buffer.compare(indexed(dir, "legacy.txt"), changed)).toBe(0);
    await press(diff, "u");
    expect(Buffer.compare(indexed(dir, "legacy.txt"), base)).toBe(0);
  });

  test("stages a hunk too large for one command line", async () => {
    const dir = repo();
    // A Windows request carries far less, so fewer lines fill the same number of requests there.
    const count = WINDOWS ? 400 : 3000;
    const big = Array.from({ length: count }, (_, index) => `added line number ${index} ${"pad".repeat(8)}`).join("\n");
    const worktree = `${numbered(40)}${big}\n`;
    writeFileSync(join(dir, "a.txt"), worktree);
    const { load, press } = setup(dir);

    const diff = await load("patch");
    expect(diff.added).toBe(count);
    await press(diff, "y");
    expect(indexed(dir, "a.txt").toString()).toBe(worktree);
    await press(diff, "u");
    expect(staged(dir)).toBe("");
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("reports a hunk git refuses and keeps it pending", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE" }));
    const { load, press } = setup(dir);
    const diff = await load("patch");
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "OTHER" }));
    git(dir, "add", "a.txt");

    await expect(press(diff, "y")).rejects.toThrow(/patch (failed|does not apply)/);
    expect(diff).toMatchObject({ hunkIndex: 0, hunkState: "pending" });
    await press(diff, "u");
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 3: "OTHER" }));
  });

  test("a comment is sent with the file, line and hunk", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 30: "```THIRTY\x07" }));
    const { context, row, load, press } = setup(dir);
    const diff = await load("patch");

    await press(diff, "o");
    expect(diff.comment).toBe("");
    for (const key of ["q", "y", " ", "é", "x", "Backspace", "Up"]) expect(await press(diff, key)).toBeNull();
    expect(diff.comment).toBe("qy é");
    await diffEvent(context, row, "tmux", diff, { type: "paste", text: " add\r\na\x1b[2Jtest" }, 10, null);
    expect(diff.comment).toBe("qy é add a [2Jtest");
    expect(staged(dir)).toBe("");

    const effect = await press(diff, "Enter");
    expect(effect).toEqual({
      type: "send",
      text: [
        "a.txt:27", "", "````diff", "@@ -27,7 +27,7 @@ line 26", " line 27", " line 28", " line 29", "-line 30",
        "+```THIRTY", " line 31", " line 32", " line 33", "````", "", "qy é add a [2Jtest",
      ].join("\n"),
    });
    expect(diff.comment).toBeUndefined();

    await press(diff, "o");
    await press(diff, "x");
    expect(await press(diff, "Esc")).toBeNull();
    expect(diff).toMatchObject({ mode: "patch", hunkIndex: 0 });
    expect(diff.comment).toBeUndefined();
    await press(diff, "o");
    expect(await press(diff, "Enter")).toBeNull();
    await press(diff, "o");
    expect(await press(diff, "Ctrl+c")).toEqual({ type: "quit" });
  });
});

describe("delta", () => {
  test("renders each file through delta and keeps only its colours", async () => {
    const dir = repo({ "a.txt": numbered(40), "b.txt": "one\n" });
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE" }));
    writeFileSync(join(dir, "b.txt"), "two\n");
    const { load, press } = setup(dir, "on");

    const diff = await load("wip");
    expect(diff.files.map(file => file.path)).toEqual(["a.txt", "b.txt"]);
    expect(diff.lines[diff.files[0].line]).toBe("\x1b[32mdiff --git a/a.txt b/a.txt\x1b[0m");
    expect(diff.lines[diff.files[1].line]).toBe("\x1b[32mdiff --git a/b.txt b/b.txt\x1b[0m");
    expect(diff.lines).toContain("\x1b[32m+THREE\x1b[0m");
    expect({ added: diff.added, deleted: diff.deleted }).toEqual({ added: 2, deleted: 2 });
    expect(diff.lines.filter(line => CONTROL.test(line.replace(/\x1b\[[0-9;]*m/g, "")) || line.includes("evil"))).toEqual([]);

    await press(diff, "a");
    expect(diff.hunkCount).toBe(2);
    expect(diff.lines[0]).toBe("\x1b[32mdiff --git a/a.txt b/a.txt\x1b[0m");
    expect(diff.lines).toContain("\x1b[32m+THREE\x1b[0m");
    await press(diff, "y");
    expect(diff.lines).toContain("\x1b[32m+two\x1b[0m");
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 3: "THREE" }));
  });

  test("falls back to the raw diff when delta fails", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE" }));
    const diff = await setup(dir, "off").load("wip");
    expect(diff.lines).toContain("+THREE");
    expect(diff.lines.join("")).not.toContain("\x1b");
  });
});

describe("hosts", () => {
  test("runs everything through the row's host and keeps that target", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), numbered(40, { 3: "THREE" }));
    const other = repo();
    writeFileSync(join(other, "a.txt"), numbered(40, { 9: "NINE" }));
    const local = defaultContext({ cwd: root, home: root, env: env() });
    const asked = [];
    const commands = [];
    const context = {
      ...local,
      local: { ...local.local, exec: () => Promise.reject(new Error("must not run on the controller")) },
      ioFor: async (host, mux) => {
        asked.push(`${host}/${mux}`);
        return {
          ...local.local,
          exec: (argv, opts) => {
            commands.push(argv.slice(0, 2).join(" "));
            return local.local.exec(argv, { ...opts, cwd: root });
          },
        };
      },
    };
    const row = { host: "box", path: dir, lane: { mux: "herdr" }, mux: "rex", base: null };
    const elsewhere = { host: "other-box", path: other, lane: null, mux: null, base: null };
    const key = name => ({ type: "key", key: name, raw: name });

    const diff = await loadDiff(context, row, "tmux", "patch", null);
    await diffEvent(context, elsewhere, "tmux", diff, key("y"), 10, null);
    expect(indexed(dir, "a.txt").toString()).toBe(numbered(40, { 3: "THREE" }));
    expect(staged(other)).toBe("");
    expect(new Set(asked)).toEqual(new Set(["box/herdr"]));
    expect(new Set(commands)).toEqual(new Set(["node -e"]));

    const copy = { ...diff };
    await diffEvent(context, elsewhere, "tmux", copy, key("j"), 10, null);
    expect(copy).toMatchObject({ mode: "patch", hunkCount: 1 });
    expect(copy.lines).toContain("+NINE");
    expect(asked.at(-1)).toBe("other-box/tmux");
  });

  test("reports a path that is not a worktree", async () => {
    const dir = mkdtempSync(join(root, "plain-"));
    await expect(setup(dir).load("wip")).rejects.toThrow(/not a git repository/);
  });
});

describe("patch text", () => {
  test("reads quoted, renamed and combined file headers", () => {
    expect(unquotePath('"a/t\\tab \\303\\251 \\"q\\" \\\\"')).toBe('a/t\tab \xc3\xa9 "q" \\');
    expect(unquotePath("plain name")).toBe("plain name");
    const files = parseDiff([
      'diff --git "a/sp\\tace" "b/sp\\tace"', "old mode 100644", "new mode 100755",
      "diff --git a/old name b/new name", "similarity index 90%", "rename from old name", "rename to new name",
      "diff --git a/gone b/gone", "deleted file mode 100644", "--- a/gone\t", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
      "diff --git a/dir/b in b/dir/b in", "Binary files a/dir/b in and b/dir/b in differ",
      "diff --cc both.txt", "index 1,2..3", "@@@ -1,1 -1,1 +1,5 @@@", "++<<<<<<< HEAD",
    ].join("\n") + "\n");
    expect(files.map(file => file.path)).toEqual(["sp\tace", "new name", "gone", "dir/b in", "both.txt"]);
    expect(files.map(file => file.start)).toEqual([0, 3, 7, 13, 15]);
    expect(files.map(file => file.applicable)).toEqual([true, true, true, true, false]);
    expect(files[2].hunks).toHaveLength(1);
  });

  test("does not split a hunk with one run of changes", () => {
    const [file] = parseDiff("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,4 +1,5 @@\n a\n-b\n+B\n+C\n\\ No newline at end of file\n c\n");
    expect(splitHunk(file.hunks[0])).toBeNull();
  });

  test("makes lines safe to print", () => {
    expect(displayLine("+a\tb\x1b]0;title\x07\r")).toBe("+a       b]0;title");
    expect(displayColored("\x1b[1;38;2;1;2;3mhi\x1b[0m\x1b[?25l\x1b]8;;u\x07\x1b[K\xc2\x9b2J\tend\x1b\n")).toEqual([
      "\x1b[1;38;2;1;2;3mhi\x1b[0m2J    end\x1b[0m",
    ]);
  });
});
