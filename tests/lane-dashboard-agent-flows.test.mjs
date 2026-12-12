// Agents tab workflows, typed as terminal bytes into the real runtime, decoder, model, renderer,
// dialogs, diff keys and actions. Scan results, drivers, settings, git and the browser are fakes.
import { afterEach, describe, expect, test } from "bun:test";
import { DASHBOARD_DEFAULTS } from "../scripts/lib/config.mjs";
import { startTerminal, until } from "./dashboard-terminal.mjs";

const agent = (handle, extra = {}) => ({
  id: `a:${extra.host ?? "local"}:${handle}`, host: "local", project: "o/repo", handle, branch: handle,
  path: `/w/${handle}`, cwd: `/w/${handle}`, session: `s-${handle}`, mux: "near", lane: null, record: "untracked",
  status: "working", elapsed: 10, order: 0, current: false, stale: false, main: false, kept: false,
  kind: "claude", title: "", base: null, git: null, pr: null, ...extra,
});
/** Snapshot order is alpha, bravo, charlie; priority sort shows bravo, charlie, alpha. */
const trio = () => [
  agent("alpha", { order: 0, status: "working", current: true }),
  agent("bravo", { order: 1, status: "waiting", pr: { number: 7, url: "https://example.test/pr/7", state: "OPEN" } }),
  agent("charlie", { order: 2, status: "done" }),
];

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

async function start({ agents = trio(), config = {} } = {}) {
  /** Everything sent to any multiplexer, as [mux, method, session, ...rest]. */
  const sent = [];
  const gone = new Set();
  const states = new Map();
  const driver = (id) => ({
    id,
    alive: async (session) => !gone.has(session),
    status: async (session) => (gone.has(session) ? null : { state: states.get(session) ?? "idle" }),
    capture: async (session) => `output of ${id} ${session}`,
    focus: async (session) => void sent.push([id, "focus", session]),
    keys: async (session, keys) => void sent.push([id, "keys", session, ...keys]),
    send: async (session, text, opts) => void sent.push([id, "send", session, text, opts]),
    isCurrent: async () => false,
    close: async (session) => void sent.push([id, "close", session]),
  });
  const drivers = { near: driver("near"), far: driver("far") };
  const world = { agents };
  const opened = [];
  const saves = [];
  const local = {
    os: "linux",
    // The browser opener is recorded. The diff helper gets an empty diff back.
    exec: async (argv) => {
      if (argv[0] === "xdg-open") opened.push(argv);
      return { code: 0, stdout: JSON.stringify({ raw: "", base: "main", top: "/w" }), stderr: "" };
    },
  };
  const terminal = startTerminal(
    {
      cwd: "/nowhere",
      stdout: { write: () => true },
      stderr: { write: () => true },
      driverFor: async (id) => drivers[id],
      local,
      ioFor: async () => local,
    },
    {},
    {
      settings: {
        loadSettings: async () => ({ config: { ...DASHBOARD_DEFAULTS, ...config }, prefs: {} }),
        saveSettings: async (_context, changes) => void saves.push(changes),
      },
      data: {
        // Longer than the typeahead timer, so keys are accepted by the time a scan lands.
        refresh: async () => {
          await new Promise((done) => setTimeout(done, 5));
          return { agents: structuredClone(world.agents), worktrees: [], warnings: [] };
        },
      },
      metadata: { gitLog: async () => "" },
    },
    { tick: 10, refresh: 10, preview: 5, remotePreview: 5, inputPreview: 5, selectDelay: 0, typeahead: 0, save: 1 },
    120, 32,
  );
  cleanups.push(terminal.quit);
  await until(() => terminal.state && !terminal.state.loading && terminal.frame.hits.some(hit => hit.action === "row"), "the first rows on screen");
  const { state, text } = terminal;
  const app = Object.assign(terminal, {
    world, sent, gone, states, opened, saves,
    selected: () => state.rows[state.index]?.handle,
    order: () => state.rows.map((row) => row.handle).join(" "),
    on: (handle) => until(() => app.selected() === handle, `selection on ${handle}`),
    sees: (part) => until(() => text().includes(part), `screen to show "${part}"`),
    did: (count) => until(() => sent.length >= count, `${count} driver calls, got ${JSON.stringify(sent)}`),
    /** Click the drawn row of an agent; button 0 is left, 2 is right. */
    click(handle, button = 0) {
      const index = state.rows.findIndex((row) => row.handle === handle);
      const hit = terminal.frame.hits.find((h) => h.action === "row" && h.value === index);
      app.type(`\x1b[<${button};${hit.x + 1};${hit.y + 1}M`);
    },
    /** Replace the scan result and wait until the dashboard shows it. */
    async rescan(next) {
      world.agents = next;
      const wanted = JSON.stringify(next);
      await until(() => JSON.stringify(state.snapshot.agents) === wanted, "the rescan");
    },
  });
  return app;
}

describe("jumping and peeking", () => {
  test("after sorting, peek, number keys and Enter reach the agent on that line", async () => {
    const app = await start({ config: { close_on_jump: false } });
    expect(app.order()).toBe("bravo charlie alpha");
    await app.sees("output of near s-bravo");
    app.type("sss"); // priority, project, recency, natural
    await until(() => app.order() === "alpha bravo charlie", "snapshot order");
    expect(app.selected()).toBe("bravo");
    app.type("p");
    await app.did(1);
    app.type("3");
    await app.did(2);
    app.type("k\r");
    await app.did(3);
    expect(app.sent).toEqual([["near", "focus", "s-bravo"], ["near", "focus", "s-charlie"], ["near", "focus", "s-bravo"]]);
    expect(app.code).toBeUndefined();
  });

  test("with close_on_jump off the dashboard stays open and Backspace toggles between two agents", async () => {
    const app = await start({ config: { close_on_jump: false } });
    app.type("\r"); // bravo
    app.type("j\r"); // charlie
    app.type("\x7f");
    await app.did(3);
    app.type("\x7f");
    await app.did(4);
    expect(app.sent.map(([, , session]) => session)).toEqual(["s-bravo", "s-charlie", "s-bravo", "s-charlie"]);
    app.type("j");
    await app.on("alpha");
  });

  test("by default a jump closes the dashboard and saves the target to return to", async () => {
    const app = await start();
    app.type("\r");
    await app.running;
    expect(app.code).toBe(0);
    expect(app.keyboard.isRaw).toBe(false);
    expect(app.saves.at(-1)).toMatchObject({ jumpedId: "a:local:bravo" });
  });

  test("an agent that exited before the jump is reported and the dashboard stays", async () => {
    const app = await start();
    app.gone.add("s-bravo");
    app.type("\r");
    await app.sees("The agent in 'bravo' is gone");
    expect(app.sent).toEqual([]);
    expect(app.code).toBeUndefined();
  });

  test("a double click jumps to the clicked agent and a right click peeks through its menu", async () => {
    const app = await start({ config: { close_on_jump: false } });
    app.click("alpha");
    app.click("alpha");
    await app.did(1);
    app.click("charlie", 2);
    await until(() => app.state.dialog?.kind === "menu", "the row menu");
    app.type("p");
    await app.did(2);
    expect(app.sent).toEqual([["near", "focus", "s-alpha"], ["near", "focus", "s-charlie"]]);
  });
});

describe("typing to an agent", () => {
  test("keys and pastes reach only that agent, Esc leaves, and q then quits", async () => {
    const app = await start();
    app.type("ji");
    await app.sees("output of near s-charlie");
    app.type("q");
    app.type("\x1b[A");
    app.type("\x1b[200~two\nlines\x1b[201~");
    await app.did(3);
    app.type("\x1b");
    await until(() => app.state.mode === "normal", "input mode to end");
    expect(app.sent).toEqual([
      ["near", "send", "s-charlie", "q", { submit: false, paste: false }],
      ["near", "keys", "s-charlie", "Up"],
      ["near", "send", "s-charlie", "two\nlines", { submit: false, paste: true }],
    ]);
    app.type("q");
    await app.running;
    expect(app.sent).toHaveLength(3);
  });

  test("with a custom exit key, Esc goes to the agent", async () => {
    const app = await start({ config: { input_exit_key: "Ctrl+q" } });
    app.type("i");
    app.type("\x1b");
    await app.did(1);
    app.type("\x11");
    await until(() => app.state.mode === "normal", "input mode to end");
    expect(app.sent).toEqual([["near", "keys", "s-bravo", "Escape"]]);
  });

  test("a rescan that reorders or drops the target never redirects what is typed", async () => {
    const app = await start();
    app.type("i");
    await until(() => app.state.mode === "input", "input mode");
    const [alpha, bravo, charlie] = trio();
    await app.rescan([alpha, { ...bravo, status: "working", elapsed: 99 }, charlie]);
    expect(app.order()).toBe("charlie alpha bravo");
    app.type("a");
    await app.did(1);
    await app.rescan([alpha, charlie]);
    app.type("x");
    await app.sees("Input paused · Esc exit · Agent unavailable");
    await app.rescan([alpha, bravo, charlie]);
    app.type("b");
    await app.did(2);
    expect(app.sent.map(([, , session, value]) => [session, value])).toEqual([["s-bravo", "a"], ["s-bravo", "b"]]);
  });
});

describe("commit, merge and stop", () => {
  test("c and m submit the configured prompts, from the list and the palette", async () => {
    const app = await start({ config: { commit: "please commit", merge: "!merge it" } });
    app.type("jc"); // charlie
    await app.did(1);
    app.type(":");
    await until(() => app.state.dialog?.kind === "palette", "the palette");
    app.type("merge with\r");
    await app.did(2);
    expect(app.sent).toEqual([
      ["near", "send", "s-charlie", "please commit", { submit: true, paste: false }],
      ["near", "send", "s-charlie", "!merge it", { submit: true, paste: false }],
    ]);
  });

  test("an agent waiting for an answer gets no prompt", async () => {
    const app = await start();
    app.states.set("s-bravo", "blocked");
    app.type("c");
    await app.sees("Agent in 'bravo' is waiting for input");
    app.type("m");
    await app.sees("merge: Agent in 'bravo' is waiting for input");
    expect(app.sent).toEqual([]);
  });

  test("commit from the diff goes to the agent the diff was opened for, after it moves", async () => {
    const app = await start({ config: { commit: "please commit" } });
    app.type("jd");
    await app.sees("No uncommitted changes");
    const [alpha, bravo, charlie] = trio();
    await app.rescan([alpha, bravo, { ...charlie, status: "working", elapsed: 99 }]);
    app.type("c");
    await app.did(1);
    app.type("q");
    await until(() => app.state.diff === null, "the diff to close");
    expect(app.sent).toEqual([["near", "send", "s-charlie", "please commit", { submit: true, paste: false }]]);
  });

  test("X stops nothing until y, and y stops the agent the question named", async () => {
    const app = await start();
    app.type("X");
    await app.sees("Kill agent 'bravo'?");
    app.type("n");
    await until(() => app.state.dialog === null, "the dialog to close");
    expect(app.sent).toEqual([]);
    app.type("X");
    await app.sees("Kill agent 'bravo'?");
    const [alpha, bravo, charlie] = trio();
    await app.rescan([alpha, { ...bravo, status: "working", elapsed: 99 }, charlie]);
    app.type("y");
    await app.did(1);
    expect(app.sent).toEqual([["near", "close", "s-bravo"]]);
  });

  test("o and O open the selected agent's pull request and its checks", async () => {
    const app = await start();
    app.type("oO");
    await until(() => app.opened.length === 2, "two browser calls");
    expect(app.opened).toEqual([["xdg-open", "https://example.test/pr/7"], ["xdg-open", "https://example.test/pr/7/checks"]]);
    app.type("jo");
    await app.sees("No pull request");
    expect(app.opened).toHaveLength(2);
  });
});

describe("filters", () => {
  test("actions follow the / filter, and Esc clears it before it quits", async () => {
    const app = await start({ config: { close_on_jump: false } });
    app.type("/alp\r");
    await until(() => app.order() === "alpha", "only alpha");
    app.type("p");
    await app.did(1);
    expect(app.sent).toEqual([["near", "focus", "s-alpha"]]);
    app.type("\x1b");
    await until(() => app.order() === "bravo charlie alpha", "the filter to clear");
    expect(app.selected()).toBe("alpha");
    expect(app.code).toBeUndefined();
  });

  test("F keeps the current session, f hides stale agents, and both restore", async () => {
    const app = await start({ agents: [...trio(), agent("delta", { order: 3, status: "-" })] });
    app.type("F");
    await until(() => app.order() === "alpha", "the current session only");
    app.type("F");
    await until(() => app.order() === "bravo charlie alpha delta", "every session");
    app.type("f");
    await until(() => app.order() === "bravo charlie alpha", "stale agents hidden");
    await until(() => app.saves.some((changes) => changes.hideStale === true), "the setting to be saved");
  });
});

describe("the same handle on a local and a remote host", () => {
  const twins = () => [
    agent("twin", { order: 0, status: "working", session: "local-pane" }),
    agent("twin", { order: 1, status: "waiting", host: "box", mux: "far", session: "remote-pane" }),
  ];

  test("preview, peek, input and stop use the remote connection for the remote row only", async () => {
    const app = await start({ agents: twins(), config: { close_on_jump: false } });
    await app.sees("output of far remote-pane");
    app.type("p");
    await app.did(1);
    app.type("iz");
    await app.did(2);
    app.type("\x1b");
    await until(() => app.state.mode === "normal", "input mode to end");
    app.type("X");
    await until(() => app.state.dialog?.kind === "kill", "the question");
    app.type("y");
    await app.did(3);
    expect(app.sent).toEqual([
      ["far", "focus", "remote-pane"],
      ["far", "send", "remote-pane", "z", { submit: false, paste: false }],
      ["far", "close", "remote-pane"],
    ]);
  });

  test("moving to the local row switches the preview and the commit target", async () => {
    const app = await start({ agents: twins(), config: { commit: "go" } });
    app.type("j");
    await app.sees("output of near local-pane");
    app.type("c");
    await app.did(1);
    expect(app.sent).toEqual([["near", "send", "local-pane", "go", { submit: true, paste: false }]]);
  });
});
