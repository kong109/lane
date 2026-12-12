import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { dialogEvent, openDialog } from "../scripts/lib/dashboard/dialogs.mjs";
import { diffEvent, loadDiff } from "../scripts/lib/dashboard/diff.mjs";
import { commands, createModel, helpCommands, setSnapshot } from "../scripts/lib/dashboard/model.mjs";

const keysOf = (list) => list.map(({ key }) => key);
const key = (name) => ({ type: "key", key: name, raw: name });

function diffState(diff) {
  const state = createModel();
  state.diff = diff;
  return state;
}

/** Services as the runtime builds them: the palette reads `commands`, help reads `helpCommands`. */
const paletteServices = (state) => ({ commands: () => commands(state) });
const helpServices = (state) => ({ commands: () => helpCommands(state) });

describe("diff commands", () => {
  test("the WIP diff lists its own shortcuts, not the table's", () => {
    const state = diffState({ mode: "wip" });
    expect(commands(state)).toEqual([
      { key: "j", label: "Scroll down one line" },
      { key: "k", label: "Scroll up one line" },
      { key: "Ctrl+d", label: "Scroll down one page" },
      { key: "Ctrl+u", label: "Scroll up one page" },
      { key: "Tab", label: "Switch to review diff" },
      { key: "a", label: "Enter patch mode" },
      { key: "c", label: "Commit with agent" },
      { key: "m", label: "Merge with agent" },
      { key: ":", label: "Open command palette" },
      { key: "?", label: "Show help" },
      { key: "q", label: "Close diff" },
      { key: "Ctrl+c", label: "Quit" },
    ]);
    expect(helpCommands(state)).toEqual(commands(state));
  });

  test("the review diff switches back to WIP and has no patch mode", () => {
    const list = commands(diffState({ mode: "review" }));
    expect(list).toContainEqual({ key: "Tab", label: "Switch to WIP diff" });
    expect(keysOf(list)).not.toContain("a");
  });

  test("patch mode lists hunk commands that can run on the current hunk", () => {
    const state = diffState({ mode: "patch", hunkIndex: 0, hunkCount: 2, hunkState: "pending" });
    expect(keysOf(commands(state))).toEqual(["y", "n", "u", "s", "o", "j", "Ctrl+d", "Ctrl+u", ":", "?", "q", "Ctrl+c"]);
    expect(commands(state)).toContainEqual({ key: "q", label: "Exit patch mode" });

    state.diff = { mode: "patch", hunkIndex: 1, hunkCount: 2, hunkState: "staged" };
    expect(keysOf(commands(state))).toEqual(["y", "n", "u", "o", "k", "Ctrl+d", "Ctrl+u", ":", "?", "q", "Ctrl+c"]);
  });

  test("patch help lists every shortcut even with no hunks", () => {
    const state = diffState({ mode: "patch", hunkIndex: 0, hunkCount: 0 });
    expect(keysOf(commands(state))).toEqual(["u", "Ctrl+d", "Ctrl+u", ":", "?", "q", "Ctrl+c"]);
    expect(keysOf(helpCommands(state))).toEqual(
      ["y", "n", "u", "s", "o", "j", "k", "Ctrl+d", "Ctrl+u", ":", "?", "q", "Ctrl+c"],
    );
  });

  test("comment entry lists only its two keys", () => {
    const state = diffState({ mode: "patch", hunkIndex: 0, hunkCount: 1, comment: "" });
    expect(keysOf(commands(state))).toEqual(["Enter", "Esc"]);
    expect(helpCommands(state)).toEqual(commands(state));
  });

  test("a diff takes precedence over the table's filter and input modes", () => {
    const state = diffState({ mode: "wip" });
    state.mode = "filter";
    expect(keysOf(commands(state))).toContain("a");
  });
});

describe("table help", () => {
  test("lists row shortcuts that an empty table cannot run", () => {
    const state = createModel();
    setSnapshot(state, { worktrees: [], agents: [], warnings: [] });
    const runnable = keysOf(commands(state));
    const all = keysOf(helpCommands(state));
    for (const name of ["d", "c", "b", "j", "k", "Enter", "m", "X", "Ctrl+u", "Ctrl+d"]) {
      expect(runnable).not.toContain(name);
      expect(all).toContain(name);
    }
    for (const name of runnable) expect(all).toContain(name);
  });

  test("lists only the current tab's shortcuts", () => {
    const state = createModel({}, {}, { tab: "worktrees" });
    const list = helpCommands(state);
    expect(list).toContainEqual({ key: "c", label: "Close mux window" });
    expect(list).toContainEqual({ key: "a", label: "Add worktree" });
    expect(keysOf(list)).not.toContain("X");
  });

  test("input and filter modes keep their short lists", () => {
    const state = createModel({ input_exit_key: "ctrl+g" });
    state.mode = "input";
    expect(helpCommands(state)).toEqual([{ key: "Ctrl+g", label: "Exit input mode" }]);
    state.mode = "filter";
    expect(keysOf(helpCommands(state))).toEqual(["Enter", "Esc"]);
  });
});

describe("dialogs over a diff", () => {
  test("help shows the diff's title and shortcuts", async () => {
    const state = diffState({ mode: "patch", hunkIndex: 0, hunkCount: 0 });
    await openDialog(state, "help", helpServices(state));
    expect(state.dialog.title).toBe("Patch Mode");
    const text = state.dialog.lines.join("\n");
    for (const label of ["Stage hunk", "Skip hunk", "Split hunk", "Add comment", "Next hunk", "Exit patch mode"]) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain("Switch to worktree view");
  });

  test("the palette offers every diff command and returns the key it runs", async () => {
    const state = diffState({ mode: "wip" });
    const services = paletteServices(state);
    await openDialog(state, "palette", services);
    expect(keysOf(state.dialog.choices)).toEqual(keysOf(commands(state)));

    for (const name of "patch") await dialogEvent(state, key(name), services);
    expect(state.dialog.items[0]).toContain("Enter patch mode");
    expect(await dialogEvent(state, key("Enter"), services)).toEqual({ type: "key", key: "a" });
    expect(state.dialog).toBeNull();
  });
});

describe("diff commands against the real diff view", () => {
  let root;
  let dir;
  let context;
  const row = () => ({ host: "local", path: dir, lane: null, mux: null, base: null });
  const press = (diff, name) => diffEvent(context, row(), "tmux", diff, key(name), 5, null);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "lane-help-test-"));
    dir = join(root, "repo");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, "no-gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      TMPDIR: root,
    };
    const git = (...args) => execFileSync("git", args, { cwd: dir, env });
    const lines = (change = {}) =>
      Array.from({ length: 40 }, (_, index) => change[index + 1] ?? `line ${index + 1}`).join("\n") + "\n";
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "T");
    writeFileSync(join(dir, "a.txt"), lines());
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(dir, "a.txt"), lines({ 2: "two", 18: "eighteen", 22: "twenty-two", 38: "thirty-eight" }));
    context = defaultContext({ cwd: root, home: root, env });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** What `diffEvent` could change or return, to tell a handled key from an ignored one. */
  const snapshot = (diff, effect) =>
    JSON.stringify([effect, diff.mode, diff.scroll, diff.hunkIndex, diff.hunkCount, diff.hunkState, diff.comment, diff.lines]);

  test("every listed WIP command is a key the diff view acts on", async () => {
    for (const { key: name } of commands(diffState({ mode: "wip" }))) {
      const diff = await loadDiff(context, row(), "tmux", "wip", null);
      diff.scroll = 1;
      const before = snapshot(diff, null);
      const effect = await press(diff, name);
      expect([name, snapshot(diff, effect) !== before]).toEqual([name, true]);
    }
  }, 30000);

  test("every listed patch command is a key the diff view acts on", async () => {
    // The second of three hunks, after staging the first: every patch command can run.
    const second = async () => {
      execFileSync("git", ["reset", "-q"], { cwd: dir });
      const diff = await loadDiff(context, row(), "tmux", "patch", null);
      expect(diff.hunkCount).toBe(3);
      await press(diff, "y");
      expect(diff.hunkIndex).toBe(1);
      return diff;
    };
    const state = diffState(await second());
    const listed = keysOf(commands(state));
    expect(listed).toEqual(keysOf(helpCommands(state)));

    for (const name of listed) {
      const diff = await second();
      diff.scroll = 1;
      const before = snapshot(diff, null);
      const effect = await press(diff, name);
      expect([name, snapshot(diff, effect) !== before]).toEqual([name, true]);
    }
    execFileSync("git", ["reset", "-q"], { cwd: dir });
  }, 30000);

  test("a palette choice over the open diff runs in the diff view", async () => {
    const diff = await loadDiff(context, row(), "tmux", "wip", null);
    const state = diffState(diff);
    const services = paletteServices(state);
    await openDialog(state, "palette", services);
    for (const name of "patch") await dialogEvent(state, key(name), services);
    const effect = await dialogEvent(state, key("Enter"), services);
    await diffEvent(context, row(), "tmux", diff, { ...effect, raw: effect.key }, 5, null);
    expect(diff.mode).toBe("patch");
    expect(keysOf(commands(state))).toContain("y");
    await openDialog(state, "help", helpServices(state));
    expect(state.dialog.title).toBe("Patch Mode");
  });
});
