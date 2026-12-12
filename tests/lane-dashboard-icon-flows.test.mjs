import { expect, test } from "bun:test";
import { DASHBOARD_DEFAULTS } from "../scripts/lib/config.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { stripAnsi } from "../scripts/lib/dashboard/render-text.mjs";
import { startTerminal, until } from "./dashboard-terminal.mjs";

const agent = {
  id: "a", handle: "alpha", host: "local", project: "proj", path: "/w/alpha", branch: "alpha",
  window: true, session: "ref-a", kind: "claude", status: "working", order: 0,
};

test("late Rex artwork replaces the symbol and follows tab and theme changes", async () => {
  const inherited = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  let deliver;
  const pending = new Promise(resolve => { deliver = resolve; });
  const app = startTerminal(defaultContext(), { tab: "agents" }, {
    loadRexArt: () => pending,
    settings: {
      loadSettings: async () => ({ config: DASHBOARD_DEFAULTS, prefs: { theme: "night-sorbet" } }),
      saveSettings: async () => {},
    },
    data: { refresh: async () => ({ agents: [agent], worktrees: [], warnings: [] }) },
    metadata: { gitLog: async () => "" },
    actions: { capture: async () => "" },
  });
  const output = () => app.display.writes.join("");
  const cell = () => {
    const x = stripAnsi(app.frame.lines[2] ?? "").indexOf("Agent");
    return stripAnsi(app.frame.lines[3] ?? "").slice(x, x + 5).trim();
  };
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
