import { expect, test } from "bun:test";
import { DASHBOARD_DEFAULTS } from "../scripts/lib/config.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { stripAnsi } from "../scripts/lib/dashboard/render-text.mjs";
import { startTerminal, until } from "./dashboard-terminal.mjs";

const agent = {
  id: "a", handle: "alpha", host: "local", project: "proj", path: "/w/alpha", branch: "alpha",
  window: true, session: "ref-a", kind: "claude", status: "working", order: 0,
};

function start(loadRexArt, env = { REX_BLOCK: "probe" }, mux) {
  const app = startTerminal(defaultContext({ env }), { tab: "agents", mux }, {
    loadRexArt,
    settings: {
      loadSettings: async () => ({ config: DASHBOARD_DEFAULTS, prefs: { theme: "night-sorbet" } }),
      saveSettings: async () => {},
    },
    data: { refresh: async () => ({ agents: [agent], worktrees: [], warnings: [] }) },
    metadata: { gitLog: async () => "" },
    prompts: { loadPromptHistory: async () => ({ preview: "", entries: [] }) },
    actions: { capture: async () => "" },
  });
  const output = () => app.display.writes.join("");
  const cell = () => {
    const x = stripAnsi(app.frame.lines[2] ?? "").indexOf("Agent");
    return stripAnsi(app.frame.lines[3] ?? "").slice(x, x + 5).trim();
  };
  return { app, cell, output };
}

test("late Rex artwork replaces the symbol and follows tab and theme changes", async () => {
  const inherited = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  let deliver;
  const pending = new Promise(resolve => { deliver = resolve; });
  const { app, cell, output } = start(() => pending);
  try {
    await until(() => cell() === "✳", "Claude symbol");
    expect(output()).not.toContain("\x1b_G");
    deliver(new Map([["claude", "Y2xhdWRl"]]));
    await until(() => output().includes("a=p,"), "Rex placement");
    expect(cell()).toBe("");
    expect(output()).toContain(";Y2xhdWRl");
    app.type("\t");
    await until(() => output().includes("a=d,d=i,"), "Worktrees removes the logo");
    app.display.writes.length = 0;
    app.type("\t");
    await until(() => output().includes("a=p,"), "Agents restores the logo");
    app.display.writes.length = 0;
    app.type("H");
    await until(() => app.frame.lines.some(line => line.includes("Prompt history:")), "overlay opens");
    expect(output()).toContain("a=d,d=i,");
    expect(cell()).toBe("✳");
    expect(app.frame.hits.every(hit => hit.action.startsWith("prompt"))).toBe(true);
    app.display.writes.length = 0;
    app.type("\x1b");
    await until(() => output().includes("a=p,"), "Esc restores the image");
    expect(output()).not.toContain("a=t,");
    app.display.writes.length = 0;
    app.type("T");
    await until(() => cell() === "✳", "Graphite Code uses a symbol");
    expect(output()).toContain("a=d,d=i,");
    app.display.writes.length = 0;
    app.type("T");
    await until(() => output().includes("a=p,"), "color theme restores the logo");
    expect(output()).not.toContain("a=t,");
    expect(cell()).toBe("");
  } finally {
    if (inherited === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = inherited;
    await app.quit();
  }
});

test.each([
  ["Herdr", { HERDR_PANE_ID: "a", REX_BLOCK: "outer" }, undefined, "CC"],
  ["Tuios", { TUIOS_ENV: "1" }, undefined, "CC"],
  ["explicit Herdr", {}, "herdr", "CC"],
  ["explicit Tuios", { REX_BLOCK: "outer" }, "tuios", "CC"],
  ["Rex target inside Herdr", { HERDR_ENV: "1", REX_BLOCK: "outer" }, "rex", "CC"],
  ["Rex target inside Tuios", { TUIOS_ENV: "1", REX_BLOCK: "outer" }, "rex", "CC"],
  ["monochrome Rex", { REX_BLOCK: "probe" }, "rex", "✳"],
])("%s chooses the appropriate fallback even when Rex is available", async (_, env, mux, expected) => {
  const inherited = process.env.NO_COLOR;
  if (expected === "✳") process.env.NO_COLOR = "1";
  else delete process.env.NO_COLOR;
  const { app, cell, output } = start(async () => new Map([["claude", "Y2xhdWRl"]]), env, mux);
  try {
    await until(() => cell() === expected, "agent identity");
    expect(output()).not.toContain("\x1b_G");
    expect(app.frame.lines[3].includes("38;2;217;119;87")).toBe(expected === "CC");
  } finally {
    if (inherited === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = inherited;
    await app.quit();
  }
});
