import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KNOWN_AGENT_KINDS } from "../scripts/lib/agents.mjs";
import { DASHBOARD_DEFAULTS } from "../scripts/lib/config.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { dialogEvent, openDialog } from "../scripts/lib/dashboard/dialogs.mjs";
import { paletteFor } from "../scripts/lib/dashboard/render-theme.mjs";
import { parseAnsi } from "../scripts/lib/dashboard/render-text.mjs";
import { render } from "../scripts/lib/dashboard/render.mjs";
import { loadSettings, saveSettings } from "../scripts/lib/dashboard/settings.mjs";

/** `[kind, glyph, foreground]`: an RGB triple, an ANSI palette index, or the terminal default. */
const IDENTITIES = /** @type {const} */ ([
  ["claude", "CC", [0xd9, 0x77, 0x57]],
  ["codex", "CX", [0x10, 0xa3, 0x7f]],
  ["opencode", "OC", 4],
  ["gemini", "G", [0x07, 0x8e, 0xfa]],
  ["agy", "⋂", [0x89, 0x57, 0xe5]],
  ["pi", "π", [0x96, 0xbb, 0xb5]],
  ["omp", "⌥", [0xe0, 0x57, 0x35]],
  ["kiro-cli", "K", undefined],
  ["vibe", "V", [0xff, 0x82, 0x05]],
  ["copilot", "CP", [0x89, 0x57, 0xe5]],
  ["grok", "GK", [0x1d, 0x9b, 0xf0]],
  ["muse", "MU", [0x00, 0x82, 0xfb]],
]);

const inheritedNoColor = process.env.NO_COLOR;
beforeEach(() => {
  delete process.env.NO_COLOR;
});
afterAll(() => {
  if (inheritedNoColor !== undefined) process.env.NO_COLOR = inheritedNoColor;
});

/** @type {string[]} */
const tempDirs = [];
afterEach(async () => {
  while (tempDirs.length > 0) await rm(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
});

/** @param {unknown} kind @param {number} [at] */
function agent(kind, at = 0) {
  const handle = `lane-${at}`;
  return {
    host: "local", project: "lane", handle, path: `/work/${handle}`, branch: handle, merged: "unmerged",
    clean: true, age_secs: 60, window: true, status: "working", record: "lane", stale: false, main: false,
    kept: false, id: `a:${handle}`, title: "Fix it", elapsed: 75, current: false, order: 1, base: "main",
    git: null, pr: null, kind,
  };
}

/** @param {Record<string, any>} [overrides] @returns {any} */
function state(overrides = {}) {
  return {
    config: {}, tab: "agents", sort: "priority", worktreeSort: "natural", previewSize: 10, mode: "normal",
    rows: [agent("claude")], index: 0, preview: "", message: "", loading: false, dialog: null, diff: null, spinner: 0,
    ...overrides,
  };
}

/**
 * The rendered table as characters with their styles. Every glyph before the status column is one cell wide.
 *
 * @param {any} view
 */
function table(view, width = 120) {
  const lines = render(view, width, 40).lines.map((line) =>
    parseAnsi(line)[0].flatMap(([text, style]) => [...text].map((char) => ({ char, style }))),
  );
  const texts = lines.map((cells) => cells.map((cell) => cell.char).join(""));
  const top = texts.findIndex((text) => /^\s*(#|Agent)\s/.test(text));
  const header = texts[top];
  return { header, lines, texts, rows: lines.slice(top + 1, top + 1 + view.rows.length) };
}

/** @param {any} view */
function headers(view) {
  return table(view).header.trim().split(/\s+/);
}

/**
 * The text and foreground of each row's cell in the Agent column.
 *
 * @param {any} view
 */
function icons(view) {
  const { header, rows } = table(view);
  const x = header.indexOf("Agent");
  expect(x).toBeGreaterThan(-1);
  return rows.map((cells) => {
    const cell = cells.slice(x, x + 5);
    return { glyph: cell.map((c) => c.char).join("").trim(), fg: cell[0].style.fg };
  });
}

const everyKind = () => IDENTITIES.map(([kind], at) => agent(kind, at));

describe("agent kind icons", () => {
  test("every kind lane can launch has an identity", () => {
    expect(IDENTITIES.map(([kind]) => kind).sort()).toEqual([...KNOWN_AGENT_KINDS].sort());
  });

  test("draws each kind's glyph in its brand color, selected row included", () => {
    expect(icons(state({ rows: everyKind() }))).toEqual(IDENTITIES.map(([, glyph, fg]) => ({ glyph, fg })));
  });

  test("keeps brand colors under a light or colorful theme", () => {
    for (const theme of ["default-light", "emberforge", "laser-grid"]) {
      expect(icons(state({ theme }))).toEqual([{ glyph: "CC", fg: [0xd9, 0x77, 0x57] }]);
    }
  });

  test("draws a dimmed ? for an unknown or missing kind without printing its name", () => {
    const kinds = ["my-agent", "\x1b[31mevil", "constructor", "__proto__", "", null, undefined];
    const view = state({ rows: kinds.map(agent) });
    const unknown = { glyph: "?", fg: paletteFor("default").dimmed };
    expect(icons(view)).toEqual(kinds.map(() => unknown));
    const screen = table(view).texts.join("\n");
    expect(screen).not.toContain("my-agent");
    expect(screen).not.toContain("evil");
  });

  test.each([
    { theme: "graphite-code" },
    { theme: "graphite_code_light" },
    { config: { theme: "graphite-code" } },
  ])("drops every color in the grayscale theme: %o", (view) => {
    const rows = [...everyKind(), agent("my-agent", 99)];
    expect(icons(state({ ...view, rows }))).toEqual(
      [...IDENTITIES.map(([, glyph]) => glyph), "?"].map((glyph) => ({ glyph, fg: undefined })),
    );
  });

  test("drops every color when NO_COLOR is set, and ignores an empty one", () => {
    process.env.NO_COLOR = "1";
    expect(icons(state({ rows: everyKind() })).map((icon) => icon.fg)).toEqual(IDENTITIES.map(() => undefined));
    process.env.NO_COLOR = "";
    expect(icons(state())[0].fg).toEqual([0xd9, 0x77, 0x57]);
  });

  test("holds one compact width for every glyph and stays on a narrow screen", () => {
    const view = state({ rows: everyKind() });
    const { header, texts } = table(view);
    expect(header.indexOf("Project") - header.indexOf("Agent")).toBe(6);
    const project = header.indexOf("Project");
    for (const text of texts.slice(texts.indexOf(header) + 1, texts.indexOf(header) + 1 + view.rows.length)) {
      expect(text.slice(project, project + 4)).toBe("lane");
    }
    for (const width of [40, 60]) {
      const narrow = table(view, width);
      expect(narrow.header).toContain("Agent");
      expect(narrow.texts.every((text) => Bun.stringWidth(text) === width)).toBe(true);
    }
  });
});

describe("agent column defaults and choices", () => {
  test("sits after the number with the shipped config and with none", () => {
    expect(DASHBOARD_DEFAULTS.agent_columns.slice(0, 3)).toEqual(["number", "agent", "project"]);
    for (const config of [DASHBOARD_DEFAULTS, {}]) {
      expect(headers(state({ config })).slice(0, 3)).toEqual(["#", "Agent", "Project"]);
    }
  });

  test.each([
    { config: { agent_columns: ["number", "project", "title"] } },
    { config: DASHBOARD_DEFAULTS, agentColumns: ["number", "project", "title"] },
  ])("stays hidden under an earlier custom choice and is offered in the picker: %o", async (view) => {
    const current = state(view);
    expect(headers(current)).toEqual(["#", "Project", "Title"]);
    await openDialog(current, "columns", /** @type {any} */ ({}));
    expect(current.dialog.items).toContain("[ ] Agent");
  });

  test("toggles, reorders and resets from the picker", async () => {
    const current = state({ config: DASHBOARD_DEFAULTS });
    const services = /** @type {any} */ ({});
    /** @param {string[]} keys */
    const choose = async (...keys) => {
      await openDialog(current, "columns", services);
      for (const key of keys) await dialogEvent(current, { type: "key", key }, services);
      await dialogEvent(current, { type: "key", key: "Enter" }, services);
    };

    await choose("j", " ");
    expect(headers(current).slice(0, 2)).toEqual(["#", "Project"]);
    expect(headers(current)).not.toContain("Agent");

    await openDialog(current, "columns", services);
    const at = current.dialog.items.indexOf("[ ] Agent");
    await dialogEvent(current, { type: "item", index: at }, services);
    for (const key of [...Array(at - 1).fill("K"), "Enter"]) {
      await dialogEvent(current, { type: "key", key }, services);
    }
    expect(current.agentColumns.slice(0, 3)).toEqual(["number", "agent", "project"]);

    await choose("j", "J");
    expect(headers(current).slice(0, 3)).toEqual(["#", "Project", "Agent"]);

    await choose("r");
    expect(current.agentColumns).toBeNull();
    expect(headers(current).slice(0, 3)).toEqual(["#", "Agent", "Project"]);
  });

  test("keeps a saved choice and a configured order across runs", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lane-dashboard-icons-")));
    tempDirs.push(base);
    const dirs = { config: join(base, "config"), state: join(base, "state") };
    const repo = join(base, "repo");
    await Promise.all([mkdir(dirs.config), mkdir(repo)]);
    await writeFile(join(dirs.config, "config.yaml"), "dashboard:\n  agent_columns: [number, title, Agent]\n");
    const context = defaultContext({ cwd: repo, dirs });
    expect((await context.local.exec(["git", "init", "-q", repo])).code).toBe(0);
    const reopened = async () => {
      const { config, prefs } = await loadSettings(context);
      return headers(state({ config, ...prefs, previewSize: 10 }));
    };

    expect(await reopened()).toEqual(["#", "Title", "Agent"]);
    await saveSettings(context, { agentColumns: ["agent", "project"] });
    expect(await reopened()).toEqual(["Agent", "Project"]);
  });

  test("leaves the Worktrees tab's status summary and defaults alone", () => {
    expect(DASHBOARD_DEFAULTS.worktree_columns).toEqual(
      ["number", "project", "worktree", "git", "pr", "mux", "age", "agent"],
    );
    const view = state({ tab: "worktrees", config: DASHBOARD_DEFAULTS });
    const { header, rows } = table(view);
    expect(header.trim().split(/\s+/).at(-1)).toBe("Agent");
    const cell = rows[0].slice(header.indexOf("Agent")).map((c) => c.char).join("");
    expect(cell).toContain("🤖");
    expect(cell).not.toContain("CC");
  });
});
