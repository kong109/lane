// The prompt history list, driven with terminal bytes. The runtime, model,
// renderer, dialogs, input decoder and settings are real. Agents, captures,
// history and the jump are synthetic.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultContext } from "../scripts/lib/context.mjs";
import { inputFor } from "../scripts/lib/dashboard/actions.mjs";
import { createDecoder } from "../scripts/lib/dashboard/input.mjs";
import * as settings from "../scripts/lib/dashboard/settings.mjs";
import { startTerminal, until } from "./dashboard-terminal.mjs";

const NEVER = 600_000;
const TIMING = {
  tick: NEVER, refresh: 20, refreshTimeout: NEVER, preview: 10, inputPreview: 10, logPreview: NEVER,
  status: NEVER, save: NEVER, busyNotice: NEVER, blindInput: NEVER, typeahead: 0,
};

const agent = (handle, order, extra = {}) => ({
  id: handle, handle, host: "local", project: "proj", path: `/w/${handle}`, branch: `br-${handle}`,
  merged: "unmerged", clean: true, window: true, record: "lane", main: false, base: null,
  session: `session-${handle}`, status: "working", title: `${handle} task`, elapsed: 1, current: true, order, ...extra,
});
const ALPHA = agent("alpha", 1);
const BRAVO = agent("bravo", 2);

const PREVIEW = Array.from({ length: 80 }, (_, at) => `history line ${String(at).padStart(2, "0")}`).join("\n");
const LONG = Array.from({ length: 60 }, (_, at) => `step ${at + 1} of the plan`).join("\n");
const history = () => ({
  preview: PREVIEW,
  entries: [
    { line: 70, text: "newest: tidy the changelog", timestamp: new Date(2026, 11, 12, 8, 41).getTime() },
    { line: 40, text: LONG, timestamp: null },
    { line: 12, text: `oldest: ${"word ".repeat(40)}end-of-oldest`, timestamp: new Date(2026, 0, 3, 23, 5).getTime() },
  ],
});

let root;
let open = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lane prompts ")));
});
afterEach(async () => {
  for (const app of open.splice(0)) await app.quit();
  await rm(root, { recursive: true, force: true });
});

/**
 * @param {{ config?: object, load?: Function, jump?: Function, columns?: number, rows?: number }} [options]
 */
function start({ config = {}, load = async () => history(), jump = async () => {}, columns = 100, rows = 30 } = {}) {
  const world = { agents: [ALPHA, BRAVO], captures: 0 };
  const calls = { load: [], jump: [], act: [] };
  const context = defaultContext({ cwd: root, dirs: { config: join(root, "config"), state: join(root, "state") } });
  const terminal = startTerminal(context, { tab: "agents" }, {
    settings: {
      ...settings,
      loadSettings: async (ctx) => {
        const loaded = await settings.loadSettings(ctx);
        return { ...loaded, config: { ...loaded.config, close_on_jump: false, ...config } };
      },
    },
    data: { refresh: async () => structuredClone({ warnings: [], worktrees: [ALPHA, BRAVO], agents: world.agents }) },
    metadata: { gitLog: async () => "" },
    actions: {
      capture: async (_context, row) => `live ${row.handle} frame ${++world.captures}`,
      act: async (_context, _mux, action, row, options) => void calls.act.push({ action, id: row.id, ...options }),
    },
    prompts: {
      loadPromptHistory: async (_context, row) => (calls.load.push(row.id), load(row)),
      jumpToPrompt: async (_context, row, given, entry) => {
        calls.jump.push({ id: row.id, session: row.session, preview: given.preview, line: entry.line });
        await jump();
      },
    },
  }, TIMING, columns, rows);
  open.push(terminal);

  const app = Object.assign(terminal, {
    world,
    calls,
    async sees(text, present = true) {
      await until(() => app.text().includes(text) === present, `"${text}" ${present ? "to appear" : "to go"}`).catch((error) => {
        error.message += `\n${app.text()}`;
        throw error;
      });
    },
    /** The text inside the preview panel, one string per row. */
    previewRows() {
      const area = app.frame.hits.find((hit) => hit.action === "preview");
      if (!area) return [];
      return app.display.lines.slice(area.y + 1, area.y + area.h - 1).map((line) => line.slice(area.x + 1, area.x + area.w - 1).trimEnd());
    },
    /** Waits until the scan shows `handles`, in that order. */
    async scanned(...handles) {
      await until(() => app.state.rows.map((row) => row.handle).join() === handles.join(), `rows ${handles}`);
    },
    /** Waits for live output newer than what is there now, which the preview loop must have written. */
    async polls(count = 3) {
      const from = world.captures;
      await until(() => world.captures >= from + count, "more captures");
    },
    mouse(button, text) {
      const y = app.display.lines.findIndex((line) => line?.includes(text));
      expect(y).toBeGreaterThanOrEqual(0);
      app.type(`\x1b[<${button};${app.display.lines[y].indexOf(text) + 1};${y + 1}M`);
    },
    async openList() {
      await app.sees("live alpha frame");
      app.type("H");
      await app.sees("newest: tidy the changelog");
    },
  });
  return app;
}

describe("the list", () => {
  test("shows local times, a dash for an unknown one, and the selected prompt wrapped beside them", async () => {
    const app = start();
    await app.openList();
    expect(app.text()).toContain("Prompt history: alpha");
    expect(app.text()).toContain("2026-12-12 08:41");
    expect(app.text()).toContain("2026-01-03 23:05");
    expect(app.text()).toMatch(/│ —\s+│/);
    expect(app.text()).toContain("1/3");
    expect(app.calls.load).toEqual(["alpha"]);

    app.type("jj");
    await app.sees("3/3");
    // Wrapped, not cut: the end of a 200-column prompt is on screen.
    await app.sees("end-of-oldest");
    app.type("\x1b[A");
    await app.sees("2/3");
  });

  test("scrolls a prompt longer than the list, and starts each prompt from its top", async () => {
    const app = start();
    await app.openList();
    app.type("j");
    await app.sees("step 1 of the plan");
    expect(app.text()).not.toContain("step 40 of the plan");

    app.type("\x04\x04\x04\x04\x04\x04\x04\x04");
    await app.sees("step 60 of the plan");
    expect(app.text()).not.toContain("step 1 of the plan");
    app.type("\x15");
    await app.sees("step 60 of the plan", false);

    // The wheel over the text scrolls it three lines and leaves the selection alone.
    const before = /lines (\d+)-(\d+) of 60/.exec(app.text());
    const last = Number(before[2]);
    app.mouse(65, `step ${last} of the plan`);
    await app.sees(`lines ${Number(before[1]) + 3}-${last + 3} of 60`);
    expect(app.text()).toContain("2/3");
    app.type("kj");
    await app.sees("step 1 of the plan");
  });

  test("keys typed in it never reach the agent, and Esc only closes it", async () => {
    const app = start();
    await app.openList();
    app.type("icmpX5dr:? \t\x1b[200~pasted\x1b[201~");
    app.type("\x1b[13;2u");
    await until(() => app.calls.jump.length === 1, "the jump, which proves the keys before it were handled");
    expect(app.calls.act).toEqual([]);
    expect(app.state.mode).toBe("normal");

    app.type("H");
    await app.sees("newest: tidy the changelog");
    app.type("\x1b");
    await app.sees("Prompt history:", false);
    await app.sees("live alpha frame");
    expect(app.code).toBeUndefined();
  });

  test("a click selects a time, and the footer's Esc closes", async () => {
    const app = start();
    await app.openList();
    app.mouse(0, "2026-01-03 23:05");
    await app.sees("end-of-oldest");
    app.mouse(0, "Esc close");
    await app.sees("Prompt history:", false);
  });

  test("keeps the Agents table behind a centered modal and blocks background clicks", async () => {
    const app = start();
    await app.sees("live alpha frame");
    app.world.agents = [{ ...ALPHA, sessionName: "Review", tabName: "Docs" }, BRAVO];
    await until(() => app.state.rows[0].tabName === "Docs", "session and tab names");
    const size = app.frame.pageSize;
    app.type("H");
    await app.sees("newest: tidy the changelog");
    expect(app.text()).toContain("Prompt history: Review / Docs");
    const top = app.display.lines.findIndex(line => line.includes("Prompt history:"));
    const left = app.display.lines[top].indexOf("╭");
    expect(top).toBeGreaterThan(3);
    expect(left).toBeGreaterThan(0);
    expect(app.display.lines[top].indexOf("╮")).toBe(99 - left);
    expect(app.display.lines.slice(0, top).join(" ")).toContain("bravo");
    expect(app.frame.pageSize).toBe(size);
    expect(app.frame.hits.every(hit => hit.action.startsWith("prompt"))).toBe(true);
    app.mouse(0, "bravo");
    app.type("j");
    await app.sees("step 1 of the plan");
    expect(app.state.index).toBe(0);
    app.type("\x1b");
    await app.sees("Prompt history:", false);
    expect(app.state.rows[app.state.index].id).toBe("alpha");
    expect(app.frame.hits.some(hit => hit.action === "row")).toBe(true);
  });

  test("log-only prompts are readable but cannot pin or focus an unrelated location", async () => {
    const saved = history();
    saved.entries.unshift({ line: null, text: "past the scrollback", timestamp: Date.now() });
    const app = start({ load: async () => saved });
    await app.sees("live alpha frame");
    app.type("H");
    await app.sees("past the scrollback");
    expect(app.text()).toContain("Log only");
    expect(app.text()).not.toContain("Enter preview");
    app.type("\rJ\x1b[13;2uj");
    await app.sees("newest: tidy the changelog");
    expect(app.calls.jump).toEqual([]);
    expect(app.state.pin).toBeFalsy();
    expect(app.text()).toContain("Enter preview");
    app.type("\r");
    await app.sees("History: alpha");
    expect(app.previewRows()[1]).toBe("history line 70");
  });

  test("works on a small terminal", async () => {
    const app = start({ columns: 60, rows: 8 });
    await app.sees("alpha");
    app.type("H");
    await app.sees("newest: tidy");
    expect(app.text()).toContain("Enter preview");
  });
});

describe("loading", () => {
  test("says so until the history arrives, and Esc does not wait for it", async () => {
    let arrive;
    const app = start({ load: () => new Promise((resolve) => (arrive = resolve)) });
    await app.sees("live alpha frame");
    app.type("H");
    await app.sees("Loading prompt history…");
    app.type("\x1b");
    await app.sees("Prompt history:", false);

    arrive(history());
    app.type("j");
    await app.sees("live bravo frame");
    expect(app.text()).not.toContain("Prompt history:");
  });

  test("reports an agent with no prompts", async () => {
    const app = start({ load: async () => ({ preview: "", entries: [] }) });
    await app.sees("live alpha frame");
    app.type("H");
    await app.sees("No prompts found for this agent.");
    app.type("\rJj");
    app.type("\x1b");
    await app.sees("Prompt history:", false);
    expect(app.calls.jump).toEqual([]);
  });

  test("reports why the history could not be read", async () => {
    const app = start({ load: async () => Promise.reject(new Error("no transcript for this agent")) });
    await app.sees("live alpha frame");
    app.type("H");
    await app.sees("History unavailable: no transcript for this agent");
  });
});

describe("Enter: the preview held at a prompt", () => {
  test("puts the prompt near the top and keeps it there while live output goes on", async () => {
    const app = start();
    await app.openList();
    app.type("j\r");
    await app.sees("History: alpha · Esc live");
    expect(app.previewRows().slice(0, 2)).toEqual(["history line 39", "history line 40"]);

    await app.polls();
    app.world.agents = [agent("alpha", 2), agent("bravo", 1)];
    await app.scanned("bravo", "alpha");
    expect(app.previewRows().slice(0, 2)).toEqual(["history line 39", "history line 40"]);
    expect(app.text()).not.toContain("live alpha frame");

    app.type("\x1b");
    await app.sees("live alpha frame");
    expect(app.text()).not.toContain("history line");
    expect(app.code).toBeUndefined();
  });

  test("keeps the newest prompt near the top even with little output after it", async () => {
    const app = start();
    await app.openList();
    app.type("\r");
    await app.sees("History: alpha");
    expect(app.previewRows().slice(0, 2)).toEqual(["history line 69", "history line 70"]);
  });

  test("scrolls through the held history, both ways and back", async () => {
    const app = start();
    await app.openList();
    app.type("j\r");
    await app.sees("History: alpha");
    app.type("\x15");
    await until(() => app.previewRows()[0] < "history line 39", "older lines");
    app.type("\x04");
    await until(() => app.previewRows()[0] === "history line 39", "the prompt again");
    app.mouse(64, "history line 40");
    await until(() => app.previewRows()[0] === "history line 36", "the wheel to scroll up");
    await app.polls();
    expect(app.previewRows()[0]).toBe("history line 36");
  });

  for (const [name, keys, back] of [
    ["another row", "j", "k"],
    ["the other tab", "\t", "\t"],
  ]) {
    test(`returns to live output after moving to ${name} and back`, async () => {
      const app = start();
      await app.openList();
      app.type("\r");
      await app.sees("History: alpha");
      app.type(keys);
      await app.sees("History: alpha", false);
      app.type(back);
      await app.sees("live alpha frame");
      expect(app.text()).not.toContain("history line");
    });
  }

  test("input mode shows live output, so keys are never typed blind", async () => {
    const app = start();
    await app.openList();
    app.type("\r");
    await app.sees("History: alpha");
    app.type("i");
    await app.sees("INPUT: alpha");
    await app.sees("live alpha frame");
  });

  test("an agent that drops out of a scan gets its pin back, and no other agent gets it", async () => {
    const app = start();
    await app.openList();
    app.type("\r");
    await app.sees("History: alpha");

    app.world.agents = [BRAVO];
    await app.sees("live bravo frame");
    expect(app.text()).not.toContain("history line");

    app.world.agents = [ALPHA, BRAVO];
    await app.sees("History: alpha");
    expect(app.previewRows()[1]).toBe("history line 70");
  });
});

describe("Shift+Enter: the jump to the prompt", () => {
  for (const [name, bytes] of [
    ["kitty CSI u", "\x1b[13;2u"],
    ["xterm modifyOtherKeys", "\x1b[27;2;13~"],
    ["ESC CR", "\x1b\r"],
    ["J", "J"],
  ]) {
    test(`${name} jumps to the selected prompt and records the jump`, async () => {
      const app = start();
      await app.openList();
      app.type("j");
      app.type(bytes);
      await app.sees("Prompt history:", false);
      expect(app.calls.jump).toEqual([{ id: "alpha", session: "session-alpha", preview: PREVIEW, line: 40 }]);
      expect(app.state.jumpId).toBe("alpha");
      expect(app.code).toBeUndefined();
    });
  }

  test("closes the dashboard when jumps do", async () => {
    const app = start({ config: { close_on_jump: true } });
    await app.openList();
    app.type("J");
    expect(await app.running).toBe(0);
    expect(app.calls.jump).toHaveLength(1);
    expect((await settings.loadSettings(defaultContext({ cwd: root, dirs: { config: join(root, "config"), state: join(root, "state") } }))).prefs.jumpedId).toBe("alpha");
  });

  test("an unsupported jump says why and leaves the list open", async () => {
    const app = start({ config: { close_on_jump: true }, jump: async () => Promise.reject(new Error("tuios cannot scroll to a line")) });
    await app.openList();
    app.type("J");
    await app.sees("Jump failed: tuios cannot scroll to a line");
    expect(app.text()).toContain("newest: tidy the changelog");
    expect(app.state.jumpId).toBeNull();
    expect(app.code).toBeUndefined();
  });

  test("goes to the agent the list was opened for after it leaves the table", async () => {
    const app = start();
    await app.openList();
    app.world.agents = [BRAVO];
    await app.scanned("bravo");
    expect(app.text()).toContain("Prompt history: alpha");

    app.type("\r");
    await app.sees("This agent is not in the list right now");
    expect(app.state.pin).toBeNull();

    app.type("J");
    await until(() => app.calls.jump.length === 1, "the jump");
    expect(app.calls.jump[0].id).toBe("alpha");
  });
});

describe("finding it", () => {
  test("help lists H, and the command palette runs it", async () => {
    const app = start({ rows: 50 });
    await app.sees("live alpha frame");
    app.type("?");
    await app.sees("Show prompt history");
    app.type("x");
    await app.sees("any key to close", false);
    app.type(":");
    await app.sees("Command Palette");
    app.type("prompt history\r");
    await app.sees("newest: tidy the changelog");
  });

  test("is not offered on the worktrees tab or for a row without an agent session", async () => {
    const app = start();
    await app.sees("live alpha frame");
    app.type("\tH");
    await app.sees("Git Log");
    app.world.agents = [agent("alpha", 1, { session: null })];
    app.type("\t");
    await app.scanned("alpha");
    app.type("H");
    await app.sees("No agent session");
    expect(app.calls.load).toEqual([]);
  });
});

describe("Enter with modifiers", () => {
  const decode = (bytes) => {
    const events = [];
    const decoder = createDecoder((event) => events.push(event));
    decoder.write(bytes);
    decoder.end();
    return events.map((event) => event.key);
  };

  test("is read from both extended key protocols", () => {
    expect(decode("\x1b[13;2u\x1b[27;2;13~\x1b[57414;2u\x1b[13;2:1u")).toEqual(Array(4).fill("Shift+Enter"));
    // Caps Lock and Num Lock set bits of their own.
    expect(decode("\x1b[13;66u\x1b[13;130u")).toEqual(["Shift+Enter", "Shift+Enter"]);
    expect(decode("\x1b[13u\x1b[13;5u\x1b[27;6;13~")).toEqual(["Enter", "Ctrl+Enter", "Ctrl+Shift+Enter"]);
  });

  test("drops releases, unknown modifiers and other keys in those forms", () => {
    expect(decode("\x1b[13;2:3u\x1b[13;9u\x1b[97;2u\x1b[27;2;97~\x1b[u\x1b[?1u")).toEqual([]);
  });

  test("Shift+Enter is forwarded to the agent in input mode", async () => {
    const app = start();
    await app.sees("live alpha frame");
    app.type("i\x1b[27;2;13~");
    await until(() => app.calls.act.length === 1, "the forwarded key");
    expect(app.calls.act[0]).toMatchObject({ action: "input", id: "alpha" });
    expect(inputFor(app.calls.act[0].event)).toEqual({ keys: ["S-Enter"] });
  });
});
