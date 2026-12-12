import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DASHBOARD_DEFAULTS, loadConfig, loadDashboardConfig } from "../scripts/lib/config.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { loadSettings, saveSettings } from "../scripts/lib/dashboard/settings.mjs";

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rm(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
});

/**
 * A context over a fresh directory: a git repository as the working directory, and empty config and state directories.
 * @param {{ user?: string, project?: string, prefs?: string }} [files]
 */
async function workspace({ user, project, prefs } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lane-dashboard-settings-")));
  tempDirs.push(base);
  const dirs = { config: join(base, "config"), state: join(base, "state") };
  const repo = join(base, "repo");
  await Promise.all([mkdir(dirs.config), mkdir(repo)]);
  const context = defaultContext({ cwd: repo, dirs });
  const init = await context.local.exec(["git", "init", "-q", repo]);
  if (init.code !== 0) throw new Error(init.stderr);
  if (user !== undefined) await writeFile(join(dirs.config, "config.yaml"), user);
  if (project !== undefined) await writeFile(join(repo, ".lane.yaml"), project);
  if (prefs !== undefined) {
    await mkdir(dirs.state);
    await writeFile(join(dirs.state, "dashboard.json"), prefs);
  }
  return { context, dirs, repo, prefsFile: join(dirs.state, "dashboard.json") };
}

/** @param {Promise<unknown>} work */
async function messageOf(work) {
  try {
    await work;
  } catch (err) {
    return /** @type {Error} */ (err).message;
  }
  throw new Error("expected a rejection");
}

describe("dashboard config", () => {
  test("uses the defaults when no file sets a dashboard key", async () => {
    const { context } = await workspace();
    const { config } = await loadSettings(context);
    expect(config).toEqual(DASHBOARD_DEFAULTS);
    expect(config.merge).toBe("!lane merge");
    expect(config.commit).toBe("Commit staged changes with a descriptive message");
    expect(config.close_on_jump).toBe(true);
    expect(config.input_exit_key).toBe("Esc");
  });

  test("a project key overrides the user key, and the rest come from the user file", async () => {
    const { context } = await workspace({
      user: "dashboard:\n  sort_mode: recency\n  merge: /merge\n  layout: side_by_side\n  preview_size: 40\n",
      project: "dashboard:\n  merge: '!lane merge --rebase'\n  close_on_jump: false\n  theme: Emberforge\n",
    });
    const { config } = await loadSettings(context);
    expect(config).toMatchObject({
      sort_mode: "recency",
      layout: "side_by_side",
      preview_size: 40,
      merge: "!lane merge --rebase",
      close_on_jump: false,
      theme: "emberforge",
    });
  });

  test("column lists are trimmed and deduplicated, and an empty project list restores the defaults", async () => {
    const { context } = await workspace({
      user: "dashboard:\n  agent_columns: [status, title]\n  worktree_columns: [ Worktree, age, worktree ]\n",
      project: "dashboard:\n  agent_columns: []\n",
    });
    const { config } = await loadSettings(context);
    expect(config.agent_columns).toEqual(DASHBOARD_DEFAULTS.agent_columns);
    expect(config.worktree_columns).toEqual(["worktree", "age"]);
  });

  test("the input exit key is Esc or Ctrl and a letter the terminal can deliver", async () => {
    const exitKey = async (/** @type {string} */ value) => {
      const { context } = await workspace({ user: `dashboard:\n  input_exit_key: ${value}\n` });
      return (await loadSettings(context)).config.input_exit_key;
    };
    expect(await exitKey("ctrl+Q")).toBe("Ctrl+q");
    expect(await exitKey("escape")).toBe("Esc");
    expect(await messageOf(exitKey("F5"))).toContain("expected Esc or Ctrl+<letter>");
    expect(await messageOf(exitKey("Ctrl+i"))).toContain("choose another letter");
  });

  test("a bad value names its file and key", async () => {
    const cases = [
      ["sort_mode: newest", 'invalid "dashboard.sort_mode"'],
      ["preview_size: 95", 'invalid "dashboard.preview_size"'],
      ["close_on_jump: sometimes", 'invalid "dashboard.close_on_jump"'],
      ["merge: ''", 'invalid "dashboard.merge"'],
      ["colour: blue", 'unknown dashboard field "colour"'],
    ];
    for (const [line, expected] of cases) {
      const { context, repo } = await workspace({ project: `dashboard:\n  ${line}\n` });
      const message = await messageOf(loadSettings(context));
      expect(message).toContain(join(repo, ".lane.yaml"));
      expect(message).toContain(expected);
    }
    const { context } = await workspace({ user: "dashboard: yes please\n" });
    expect(await messageOf(loadSettings(context))).toContain('invalid "dashboard": expected a mapping');
  });

  test("a mistake in the dashboard mapping stops only the dashboard", async () => {
    const { context, dirs, repo } = await workspace({ project: "main_branch: trunk\ndashboard:\n  colour: blue\n" });
    const config = await loadConfig(context.local, { configDir: dirs.config, cwd: repo });
    expect(config.main_branch).toBe("trunk");
    expect(config).not.toHaveProperty("dashboard");
    await expect(loadDashboardConfig(context.local, { configDir: dirs.config, cwd: repo })).rejects.toThrow("colour");
  });

  test("works outside a git repository", async () => {
    const { context, dirs } = await workspace({ user: "dashboard:\n  theme: nord\n" });
    const config = await loadDashboardConfig(context.local, { configDir: dirs.config, cwd: dirs.config });
    expect(config.theme).toBe("nord");
  });
});

describe("dashboard preferences", () => {
  test("start from the config when nothing was saved", async () => {
    const { context } = await workspace({ user: "dashboard:\n  sort_mode: project\n  preview_size: 30\n  theme: nord\n" });
    expect((await loadSettings(context)).prefs).toEqual({
      sort: "project",
      worktreeSort: "natural",
      worktreeView: "both",
      sessionOnly: false,
      hideStale: false,
      previewSize: 30,
      theme: "nord",
      lastId: null,
      jumpedId: null,
      baseByProject: {},
    });
  });

  test("a saved preference wins over the config key that sets its starting value", async () => {
    const { context } = await workspace({
      user: "dashboard:\n  sort_mode: project\n  preview_size: 30\n",
      prefs: JSON.stringify({ sort: "natural", previewSize: 70, hideStale: true, baseByProject: { "o/r": "develop" } }),
    });
    expect((await loadSettings(context)).prefs).toMatchObject({
      sort: "natural",
      previewSize: 70,
      hideStale: true,
      baseByProject: { "o/r": "develop" },
    });
  });

  test("a damaged file or a bad value reads as unset", async () => {
    const damaged = await workspace({ prefs: "{ not json" });
    expect((await loadSettings(damaged.context)).prefs.sort).toBe("priority");

    const { context } = await workspace({
      prefs: JSON.stringify({
        sort: "sideways",
        worktreeSort: 7,
        worktreeView: "arbitrary",
        sessionOnly: "yes",
        previewSize: 5,
        theme: "",
        lastId: { id: 1 },
        baseByProject: { ok: "main", bad: 3, "": "x" },
        extra: "ignored",
      }),
    });
    expect((await loadSettings(context)).prefs).toEqual({
      sort: "priority",
      worktreeSort: "natural",
      worktreeView: "both",
      sessionOnly: false,
      hideStale: false,
      previewSize: 60,
      theme: "default",
      lastId: null,
      jumpedId: null,
      baseByProject: { ok: "main" },
    });
  });

  test("a project named __proto__ stays an ordinary key", async () => {
    const { context } = await workspace({ prefs: '{"baseByProject":{"__proto__":"evil","real":"main"}}' });
    const { prefs } = await loadSettings(context);
    expect(Object.keys(prefs.baseByProject).sort()).toEqual(["__proto__", "real"]);
    expect(/** @type {any} */ ({}).evil).toBeUndefined();
    expect(Object.getPrototypeOf(prefs.baseByProject)).toBe(Object.prototype);
  });

  test("saving keeps the stored keys it was not given", async () => {
    const { context, prefsFile } = await workspace();
    await saveSettings(context, { sort: "recency", lastId: "a" });
    await saveSettings(context, { hideStale: true, lastId: null });
    expect(JSON.parse(await readFile(prefsFile, "utf8"))).toEqual({ sort: "recency", lastId: null, hideStale: true });
    expect((await loadSettings(context)).prefs).toMatchObject({ sort: "recency", hideStale: true, lastId: null });
  });

  test("saves started together all land, and leave no temporary file", async () => {
    const { context, dirs, prefsFile } = await workspace();
    await Promise.all([
      saveSettings(context, { sort: "natural" }),
      saveSettings(context, { previewSize: 80 }),
      saveSettings(context, { baseByProject: { "o/r": "develop" } }),
    ]);
    expect(JSON.parse(await readFile(prefsFile, "utf8"))).toEqual({
      sort: "natural",
      previewSize: 80,
      baseByProject: { "o/r": "develop" },
    });
    expect(await readdir(dirs.state)).toEqual(["dashboard.json"]);
  });

  test("saving drops values the dashboard could not load back", async () => {
    const { context, prefsFile } = await workspace();
    await saveSettings(context, /** @type {any} */ ({ sort: "sideways", previewSize: 50, unknown: 1 }));
    expect(JSON.parse(await readFile(prefsFile, "utf8"))).toEqual({ previewSize: 50 });
  });

  test("a failed save rejects with the file name, and the next save still runs", async () => {
    const { context, dirs, prefsFile } = await workspace();
    await writeFile(dirs.state, "a file where the state directory should be");
    expect(await messageOf(saveSettings(context, { sort: "natural" }))).toContain(
      `cannot save dashboard settings to ${prefsFile}`,
    );
    await rm(dirs.state);
    await saveSettings(context, { sort: "natural" });
    expect(JSON.parse(await readFile(prefsFile, "utf8"))).toEqual({ sort: "natural" });
  });
});

test("saves the worktree view separately from the agent filters", async () => {
  const { context } = await workspace();
  await saveSettings(context, { worktreeView: "primary" });
  await saveSettings(context, { hideStale: true });
  expect((await loadSettings(context)).prefs).toMatchObject({ worktreeView: "primary", hideStale: true });
});

test("column orders survive independent saves and can be reset per tab", async () => {
  const { context } = await workspace();
  await saveSettings(context, { agentColumns: ["status", "title"] });
  await saveSettings(context, { worktreeColumns: ["machine", "project"] });
  expect((await loadSettings(context)).prefs).toMatchObject({
    agentColumns: ["status", "title"], worktreeColumns: ["machine", "project"],
  });
  await saveSettings(context, { agentColumns: null });
  expect((await loadSettings(context)).prefs).toMatchObject({ agentColumns: null, worktreeColumns: ["machine", "project"] });
});
