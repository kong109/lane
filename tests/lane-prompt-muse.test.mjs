import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

import { MUSE_PANE_ENV_VARS, museChanges, musePaths } from "../scripts/lib/prompt-hooks/muse.mjs";

const HOME = "/synthetic/home";
const SETTINGS = normalize("/synthetic/home/.config/muse/settings.json");
const HOOKS = normalize("/synthetic/home/.config/muse/lane-prompt-hooks.json");
const COMMAND = "'/synthetic/bin/lane' prompt-hook 'muse'";
const OTHER_HOOKS = normalize("/synthetic/it/managed-hooks.json");
const USER_HANDLER = { type: "command", command: "/synthetic/bin/user-audit" };

/** A synthetic host: the files Muse would read, in memory. */
function host(files = {}, env = {}) {
  const store = new Map(Object.entries(files).map(([path, value]) => [path, typeof value === "string" ? value : json(value)]));
  /** Applies what `museChanges` asks for and returns it. */
  const apply = async (enabled, command = COMMAND) => {
    const changes = await museChanges({ home: HOME, env, command, enabled, read: async (path) => store.get(path) ?? null });
    for (const { path, content } of changes) {
      if (content === null) store.delete(path);
      else store.set(path, content);
    }
    return changes;
  };
  return {
    install: (command) => apply(true, command),
    uninstall: (command) => apply(false, command),
    /** Edits the settings as the user would between two lane runs. */
    editSettings: (edit) => {
      const settings = JSON.parse(store.get(SETTINGS));
      edit(settings);
      store.set(SETTINGS, json(settings));
    },
    text: (path) => store.get(path) ?? null,
    doc: (path) => JSON.parse(store.get(path)),
    paths: () => [...store.keys()].sort(),
  };
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The commands Muse would run on a prompt from `doc`, a settings or hooks file. */
function commands(doc) {
  return (doc.hooks?.UserPromptSubmit ?? []).flatMap((group) => group.hooks.map((handler) => handler.command));
}

describe("install with no managed hooks file in use", () => {
  test("creates settings and a hooks file that Muse loads with the pane variables", async () => {
    const muse = host();
    const changes = await muse.install();

    expect(changes.map((change) => change.path)).toEqual([HOOKS, SETTINGS]);
    expect(muse.doc(SETTINGS)).toEqual({
      schema_version: 1,
      managed_hooks_path: HOOKS,
      managed_hooks_env_vars: [...MUSE_PANE_ENV_VARS],
    });
    expect(muse.doc(HOOKS).hooks).toEqual({ UserPromptSubmit: [{ hooks: [{ type: "command", command: COMMAND }] }] });
  });

  test("keeps every other setting, the user's hooks and the file's indentation", async () => {
    const original = {
      schema_version: 1,
      model: "synthetic-model",
      hooks: { UserPromptSubmit: [{ hooks: [USER_HANDLER] }], Stop: [{ hooks: [USER_HANDLER] }] },
      mcpServers: { docs: { command: "synthetic-mcp" } },
    };
    const muse = host({ [SETTINGS]: JSON.stringify(original, null, "\t") });
    await muse.install();

    expect(muse.doc(SETTINGS)).toEqual({ ...original, managed_hooks_path: HOOKS, managed_hooks_env_vars: [...MUSE_PANE_ENV_VARS] });
    expect(muse.text(SETTINGS)).toContain('\n\t"model": "synthetic-model"');
    expect(muse.text(SETTINGS).endsWith("\n")).toBe(false);
  });

  test("a second install changes nothing", async () => {
    const muse = host({ [SETTINGS]: { schema_version: 1, model: "synthetic-model" } });
    await muse.install();
    expect(await muse.install()).toEqual([]);
  });

  test("a new command replaces the old one", async () => {
    const muse = host();
    await muse.install("old-command");
    const changes = await muse.install("new-command");

    expect(changes.map((change) => change.path)).toEqual([HOOKS]);
    expect(commands(muse.doc(HOOKS))).toEqual(["new-command"]);
  });

  test("honors an absolute XDG_CONFIG_HOME", async () => {
    const muse = host({}, { XDG_CONFIG_HOME: "/synthetic/xdg" });
    await muse.install();
    expect(muse.paths()).toEqual([normalize("/synthetic/xdg/muse/lane-prompt-hooks.json"), normalize("/synthetic/xdg/muse/settings.json")]);
    expect(muse.doc(normalize("/synthetic/xdg/muse/settings.json")).managed_hooks_path).toBe(normalize("/synthetic/xdg/muse/lane-prompt-hooks.json"));
  });
});

describe("uninstall", () => {
  test("restores the settings file byte for byte and deletes the hooks file", async () => {
    const original = json({ schema_version: 1, model: "synthetic-model", hooks: { UserPromptSubmit: [{ hooks: [USER_HANDLER] }] } });
    const muse = host({ [SETTINGS]: original });
    await muse.install();
    const changes = await muse.uninstall();

    expect(changes).toEqual([
      { path: SETTINGS, content: original },
      { path: HOOKS, content: null },
    ]);
    expect(muse.paths()).toEqual([SETTINGS]);
  });

  test("leaves the pane variables the user listed and removes the ones lane added", async () => {
    const muse = host({ [SETTINGS]: { schema_version: 1, managed_hooks_env_vars: ["TMUX_PANE", "SYNTHETIC_VAR"] } });
    await muse.install();
    expect(muse.doc(SETTINGS).managed_hooks_env_vars).toEqual(["TMUX_PANE", "SYNTHETIC_VAR", "REX_BLOCK", "HERDR_PANE_ID", "TUIOS_PANE_ID"]);

    await muse.install();
    await muse.uninstall();
    expect(muse.doc(SETTINGS)).toEqual({ schema_version: 1, managed_hooks_env_vars: ["TMUX_PANE", "SYNTHETIC_VAR"] });
  });

  test("changes nothing when lane was never installed", async () => {
    const settings = { schema_version: 1, managed_hooks_path: OTHER_HOOKS, managed_hooks_env_vars: ["TMUX_PANE"] };
    expect(await host({ [SETTINGS]: settings }).uninstall()).toEqual([]);
    expect(await host().uninstall()).toEqual([]);
  });

  test("removes an install made with an earlier command", async () => {
    const original = json({ schema_version: 1, managed_hooks_path: OTHER_HOOKS });
    const muse = host({ [SETTINGS]: original });
    await muse.install("old-command");
    await muse.uninstall("new-command");

    expect(muse.text(SETTINGS)).toBe(original);
    expect(muse.paths()).toEqual([SETTINGS]);
  });

  test("finishes an uninstall that stopped after the settings were written", async () => {
    const muse = host({ [HOOKS]: { lane: { command: COMMAND, added_env_vars: [...MUSE_PANE_ENV_VARS] } } });
    expect(await muse.uninstall()).toEqual([{ path: HOOKS, content: null }]);
  });
});

describe("another managed hooks file is in use", () => {
  const taken = { schema_version: 1, managed_hooks_path: OTHER_HOOKS, managed_hooks_env_vars: ["SYNTHETIC_VAR"] };

  test("leaves that setting alone and hooks the prompt from settings.json", async () => {
    const muse = host({ [SETTINGS]: taken, [OTHER_HOOKS]: "synthetic content lane must not read as its own" });
    await muse.install();

    expect(muse.doc(SETTINGS)).toEqual({ ...taken, hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: COMMAND }] }] } });
    expect(muse.text(OTHER_HOOKS)).toBe("synthetic content lane must not read as its own");
    expect(commands(muse.doc(HOOKS))).toEqual([]);
    expect(await muse.install()).toEqual([]);
  });

  test("adds its handler after the user's and replaces it when the command changes", async () => {
    const muse = host({ [SETTINGS]: { ...taken, hooks: { UserPromptSubmit: [{ hooks: [USER_HANDLER] }] } } });
    await muse.install("old-command");
    await muse.install("new-command");
    expect(commands(muse.doc(SETTINGS))).toEqual([USER_HANDLER.command, "new-command"]);
  });

  test("TBH_MANAGED_HOOKS_PATH counts as in use, because Muse prefers it to the setting", async () => {
    const muse = host({}, { TBH_MANAGED_HOOKS_PATH: OTHER_HOOKS });
    await muse.install();
    expect(muse.doc(SETTINGS)).toEqual({ schema_version: 1, hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: COMMAND }] }] } });
  });

  test("moves to its own hooks file once the setting is free, without running twice", async () => {
    const muse = host({ [SETTINGS]: taken });
    await muse.install();
    muse.editSettings((settings) => {
      delete settings.managed_hooks_path;
    });
    await muse.install();

    expect(commands(muse.doc(SETTINGS))).toEqual([]);
    expect(commands(muse.doc(HOOKS))).toEqual([COMMAND]);
    expect(muse.doc(SETTINGS).managed_hooks_path).toBe(HOOKS);
  });

  test("moves back to settings.json when the user points the setting elsewhere, and takes back its variables", async () => {
    const muse = host({ [SETTINGS]: { schema_version: 1 } });
    await muse.install();
    muse.editSettings((settings) => {
      settings.managed_hooks_path = OTHER_HOOKS;
    });
    await muse.install();

    expect(muse.doc(SETTINGS)).toEqual({
      schema_version: 1,
      managed_hooks_path: OTHER_HOOKS,
      hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: COMMAND }] }] },
    });
    expect(commands(muse.doc(HOOKS))).toEqual([]);
  });
});

describe("refuses to guess", () => {
  const cases = [
    ["settings that are not JSON", { [SETTINGS]: "{ // synthetic comment\n}" }, {}, "muse_settings_invalid"],
    ["settings that are not an object", { [SETTINGS]: "[]" }, {}, "muse_settings_invalid"],
    ["a hooks member of the wrong type", { [SETTINGS]: { schema_version: 1, managed_hooks_path: OTHER_HOOKS, hooks: [] } }, {}, "muse_settings_invalid"],
    ["an env var list of the wrong type", { [SETTINGS]: { schema_version: 1, managed_hooks_env_vars: "TMUX_PANE" } }, {}, "muse_settings_invalid"],
    ["a hooks file lane did not write", { [HOOKS]: { hooks: { Stop: [{ hooks: [USER_HANDLER] }] } } }, {}, "muse_hooks_file_foreign"],
    ["a relative XDG_CONFIG_HOME", {}, { XDG_CONFIG_HOME: "relative/config" }, "muse_config_dir_relative"],
  ];
  for (const [name, files, env, code] of cases) {
    test(name, async () => {
      const muse = host(files, env);
      const before = muse.paths().map((path) => muse.text(path));
      await expect(muse.install()).rejects.toMatchObject({ code });
      expect(muse.paths().map((path) => muse.text(path))).toEqual(before);
    });
  }

  test("an empty command", async () => {
    await expect(host().install("  ")).rejects.toMatchObject({ code: "muse_command_invalid" });
  });
});

// Runs the installed Muse CLI offline (echo provider) in a temporary home: LANE_MUSE_E2E=1 bun test tests/lane-prompt-muse.test.mjs
describe.skipIf(process.env.LANE_MUSE_E2E !== "1")("Muse Code itself", () => {
  test("runs the installed hook with the prompt on stdin and the pane variables", async () => {
    const root = mkdtempSync(join(tmpdir(), "lane-prompt-muse-test-"));
    try {
      const home = join(root, "home");
      const out = join(root, "payload.json");
      const pane = join(root, "pane.txt");
      const workspace = join(root, "workspace");
      mkdirSync(workspace, { recursive: true });
      const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state") };
      const command = `cat > '${out}'; printf '%s|%s|%s|%s' "$REX_BLOCK" "$TMUX_PANE" "$HERDR_PANE_ID" "$TUIOS_PANE_ID" > '${pane}'; echo '{}'`;
      const read = async (path) => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return null;
        }
      };
      for (const { path, content } of await museChanges({ home, env, command, enabled: true, read })) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      expect(musePaths(home, env).settings).toBe(join(home, ".config", "muse", "settings.json"));

      const run = spawnSync("muse", ["exec", "--provider", "echo", "synthetic prompt"], {
        cwd: workspace,
        input: "",
        encoding: "utf8",
        env: {
          ...env,
          PATH: process.env.PATH,
          MUSE_NO_AUTO_UPDATE: "1",
          TBH_DISABLE_TELEMETRY: "1",
          TBH_DISABLE_DEFAULT_PLUGIN_INSTALL: "1",
          REX_BLOCK: "block:synthetic",
          TMUX_PANE: "%7",
          HERDR_PANE_ID: "herdr-synthetic",
          TUIOS_PANE_ID: "tuios-synthetic",
        },
      });

      // Muse prints "Hooks: N runnable · M warning" only when it skips a hook file, group or handler.
      expect(run.stderr).not.toContain("Hooks:");
      expect(run.status).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
        hook_event_name: "UserPromptSubmit",
        prompt: "synthetic prompt",
        cwd: expect.stringContaining("workspace"),
        session_id: expect.any(String),
        turn_id: expect.any(String),
      });
      expect(readFileSync(pane, "utf8")).toBe("block:synthetic|%7|herdr-synthetic|tuios-synthetic");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
