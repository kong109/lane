import { describe, expect, test } from "bun:test";
import {
  THEMES,
  commands,
  createModel,
  handleEvent,
  hitAt,
  preferences,
  recordJump,
  setSnapshot,
  updateRows,
} from "../scripts/lib/dashboard/model.mjs";

/** @typedef {import("../scripts/lib/dashboard/model.mjs").Row} Row */
/** @typedef {import("../scripts/lib/dashboard/model.mjs").State} State */

/**
 * @param {string} id
 * @param {Partial<Row>} [overrides]
 * @returns {Row}
 */
function agent(id, overrides = {}) {
  return {
    host: "local",
    project: "lane",
    handle: id,
    path: `/work/lane__worktrees/${id}`,
    branch: id,
    merged: "unmerged",
    clean: true,
    age_secs: 90,
    window: true,
    status: "working",
    record: "lane",
    stale: false,
    main: false,
    kept: false,
    id,
    lane: null,
    mux: "tmux",
    session: `sess:${id}`,
    cwd: "/work/lane",
    title: `title ${id}`,
    elapsed: 10,
    kind: "claude",
    current: true,
    order: 0,
    base: "main",
    git: null,
    pr: null,
    ...overrides,
  };
}

/**
 * @param {string} id
 * @param {Partial<Row>} [overrides]
 * @returns {Row}
 */
function worktree(id, overrides = {}) {
  return agent(id, { session: null, kind: null, title: "", elapsed: null, ...overrides });
}

const PR = { number: 7, title: "feat", url: "https://example.test/pr/7", state: /** @type {const} */ ("OPEN"), checks: null, issues: "" };

/**
 * @param {string} name
 * @returns {{ type: "key", key: string, raw: string }}
 */
const key = (name) => ({ type: "key", key: name, raw: name });

/**
 * @param {State} state
 * @param {...string} names
 * @returns {ReturnType<typeof handleEvent>}
 */
function press(state, ...names) {
  let effect = null;
  for (const name of names) effect = handleEvent(state, key(name), []);
  return effect;
}

/**
 * @param {State} state
 * @returns {string[]}
 */
const ids = (state) => state.rows.map((row) => row.id);

/**
 * @param {State} state
 * @returns {string | undefined}
 */
const selectedId = (state) => state.rows[state.index]?.id;

/**
 * @param {object} [extra]
 * @returns {State}
 */
function loaded(extra = {}) {
  const state = createModel({}, {}, extra);
  setSnapshot(state, {
    agents: [
      agent("a", { status: "working", elapsed: 5, order: 2, project: "zeta" }),
      agent("b", { status: "waiting", elapsed: 50, order: 1, project: "alpha" }),
      agent("c", { status: "stalled", elapsed: 1, order: 0, project: "alpha", current: false }),
      agent("d", { status: "done", elapsed: 20, order: 3, project: "zeta" }),
    ],
    worktrees: [
      worktree("w-main", { main: true, age_secs: 900, project: "lane" }),
      worktree("w-new", { age_secs: 10, project: "lane" }),
      worktree("w-other", { age_secs: 100, project: "other", window: false }),
    ],
    warnings: [],
  });
  return state;
}

describe("createModel", () => {
  test("opts override prefs, prefs override config, and invalid values fall back", () => {
    const state = createModel(
      { sort_mode: "recency", preview_size: 40, theme: "mossfire" },
      { sort: "bogus", theme: "nope", previewSize: 30, sessionOnly: false },
      { tab: "worktrees", session: true, previewSize: 75 },
    );
    expect(state).toMatchObject({
      tab: "worktrees",
      sort: "recency",
      worktreeSort: "natural",
      theme: "mossfire",
      previewSize: 75,
      sessionOnly: true,
      mode: "normal",
      filter: "",
      project: null,
      dialog: null,
      diff: null,
    });
  });

  test("preview size is clamped to 10..90", () => {
    expect(createModel({ preview_size: 5 }).previewSize).toBe(10);
    expect(createModel({}, { previewSize: 500 }).previewSize).toBe(90);
    expect(createModel().previewSize).toBe(60);
  });

  test("themes are the twelve named themes in order", () => {
    expect(THEMES).toEqual([
      "default",
      "emberforge",
      "glacier-signal",
      "obsidian-pop",
      "slate-garden",
      "phosphor-arcade",
      "lasergrid",
      "mossfire",
      "night-sorbet",
      "graphite-code",
      "festival-circuit",
      "teal-drift",
    ]);
  });
});

describe("sorting", () => {
  test("priority puts waiting, done, working, then stale", () => {
    expect(ids(loaded())).toEqual(["b", "d", "a", "c"]);
  });

  test.each([
    ["project", ["b", "c", "d", "a"]],
    ["recency", ["c", "a", "d", "b"]],
    ["natural", ["c", "b", "a", "d"]],
  ])("%s order", (mode, order) => {
    const state = loaded();
    state.sort = /** @type {State["sort"]} */ (mode);
    updateRows(state);
    expect(ids(state)).toEqual(order);
  });

  test("s asks for the sort picker on both tabs and changes no order by itself", () => {
    for (const tab of /** @type {const} */ (["agents", "worktrees"])) {
      const state = loaded({ tab });
      const before = ids(state);
      expect(press(state, "s")).toEqual({ type: "sort" });
      expect(ids(state)).toEqual(before);
      expect(commands(state).find((command) => command.key === "s")?.label).toBe("Choose sort order");
    }
  });

  test.each([
    ["session", ["home-api", "home-build", "home-unnamed", "work-api", "work-zed", "only-tab", "bare", "blank"]],
    ["tab", ["home-api", "work-api", "only-tab", "home-build", "work-zed", "home-unnamed", "bare", "blank"]],
  ])("%s order ignores case and puts missing names last", (mode, order) => {
    const state = createModel({}, { sort: /** @type {State["sort"]} */ (mode) });
    const named = (/** @type {string} */ id, /** @type {string | undefined} */ sessionName, /** @type {string | undefined} */ tabName) =>
      agent(id, { sessionName, tabName });
    setSnapshot(state, {
      agents: [
        named("bare", undefined, undefined),
        named("work-zed", "work", "Zed"),
        named("home-unnamed", "Home", undefined),
        named("only-tab", undefined, "api"),
        named("blank", " ", "\x1b\x07"),
        named("home-build", "home", "Build"),
        named("work-api", "Work", "api"),
        named("home-api", "Home", "API"),
      ],
      worktrees: [],
      warnings: [],
    });
    expect(ids(state)).toEqual(order);
  });

  test("worktrees sort natural then by age, newest first", () => {
    const state = loaded({ tab: "worktrees" });
    expect(ids(state)).toEqual(["w-main", "w-new", "w-other"]);
    state.worktreeSort = "age";
    updateRows(state);
    expect(ids(state)).toEqual(["w-new", "w-other", "w-main"]);
    expect(state.sort).toBe("priority");
  });

  test("ties keep snapshot order and unknown elapsed sorts last", () => {
    const state = createModel();
    setSnapshot(state, {
      agents: [agent("x", { elapsed: null }), agent("y", { elapsed: 3 }), agent("z", { elapsed: 3 })],
      worktrees: [],
      warnings: [],
    });
    expect(ids(state)).toEqual(["y", "z", "x"]);
  });
});

describe("filters", () => {
  test("f cycles the worktree view by Git role, independently of branch and Agents filters", () => {
    const state = loaded({ tab: "worktrees" });
    const worktrees = [
      worktree("clone", { main: true, branch: "release" }),
      worktree("linked", { branch: "main", host: "box" }),
      worktree("detached", { branch: null }),
    ];
    const snapshot = { ...state.snapshot, worktrees };
    setSnapshot(state, snapshot);
    expect(state.worktreeView).toBe("both");
    expect(state.rows).toHaveLength(3);
    press(state, "f");
    expect(ids(state)).toEqual(["clone"]);
    expect(press(state, "R")).toBeNull();
    press(state, "f");
    expect(ids(state).sort()).toEqual(["detached", "linked"]);
    setSnapshot(state, snapshot);
    expect(ids(state)).not.toContain("clone");
    press(state, "Tab");
    expect(state.rows).toHaveLength(4);
    press(state, "f", "Tab");
    expect(state.worktreeView).toBe("linked");
    expect(state.rows).toHaveLength(2);
    press(state, "f");
    expect(state.rows).toHaveLength(3);
  });

  test("type, project and search filters combine and an empty result can be cycled", () => {
    const state = loaded({ tab: "worktrees" });
    state.project = "lane";
    state.filter = "w-new";
    press(state, "f");
    expect(ids(state)).toEqual([]);
    press(state, "f");
    expect(ids(state)).toEqual(["w-new"]);
    const saved = preferences(state);
    expect(createModel({}, saved).worktreeView).toBe("linked");
    expect(createModel({}, { worktreeView: "unknown" }).worktreeView).toBe("both");
    expect(state.project).toBe("lane");
    expect(state.filter).toBe("w-new");
  });

  test("f hides stale agents and F keeps the current session only", () => {
    const state = loaded();
    press(state, "f");
    expect(ids(state)).toEqual(["b", "d", "a"]);
    press(state, "f", "F");
    expect(ids(state)).toEqual(["b", "d", "a"]);
    expect(state.sessionOnly).toBe(true);
    expect(state.hideStale).toBe(false);
  });

  test("/ filters as typed, Enter keeps it, Esc clears it", () => {
    const state = loaded();
    press(state, "/");
    expect(state.mode).toBe("filter");
    press(state, "A", "l", "p");
    expect(state.filter).toBe("Alp");
    expect(ids(state)).toEqual(["b", "c"]);
    press(state, "Backspace", "Enter");
    expect(state.mode).toBe("normal");
    expect(state.filter).toBe("Al");
    expect(press(state, "Esc")).toBeNull();
    expect(state.filter).toBe("");
    expect(ids(state)).toHaveLength(4);
  });

  test("Agents search combines the agent kind with its session and tab names", () => {
    const state = loaded();
    const agents = state.snapshot.agents.map(row => ({
      ...row,
      kind: row.id === "a" ? "claude" : "codex",
      sessionName: row.id === "c" ? "Home" : "Office",
      tabName: row.id === "d" ? "Plan" : "Build",
    }));
    setSnapshot(state, { ...state.snapshot, agents });
    press(state, "/", ..."codex office build", "Enter");
    expect(ids(state)).toEqual(["b"]);
  });

  test("keys typed into the filter never run commands", () => {
    const state = loaded();
    press(state, "/");
    expect(press(state, "q", "X", "1")).toBeNull();
    expect(state.filter).toBe("qX1");
    expect(press(state, "Esc")).toBeNull();
    expect(state.mode).toBe("normal");
  });

  test("a paste into the filter loses its control characters", () => {
    const state = loaded();
    press(state, "/");
    handleEvent(state, { type: "paste", text: "al\x1b[31m\npha" }, []);
    expect(state.filter).toBe("al [31m pha");
  });

  test("a paste in normal mode is ignored", () => {
    const state = loaded();
    expect(handleEvent(state, { type: "paste", text: "qX" }, [])).toBeNull();
    expect(state.mode).toBe("normal");
  });

  test("project applies to the worktrees tab only", () => {
    const state = loaded({ tab: "worktrees" });
    state.project = "other";
    updateRows(state);
    expect(ids(state)).toEqual(["w-other"]);
    press(state, "Tab");
    expect(ids(state)).toHaveLength(4);
  });
});

describe("selection", () => {
  test("j and k wrap, Home, End and page keys do not", () => {
    const state = loaded();
    state.pageSize = 3;
    expect(selectedId(state)).toBe("b");
    press(state, "k");
    expect(selectedId(state)).toBe("c");
    press(state, "j", "Down");
    expect(selectedId(state)).toBe("d");
    press(state, "End", "PageDown");
    expect(state.index).toBe(3);
    press(state, "PageUp");
    expect(state.index).toBe(0);
    press(state, "End", "Home");
    expect(state.index).toBe(0);
  });

  test("the selected row stays selected when data re-sorts", () => {
    const state = loaded();
    press(state, "j", "j");
    expect(selectedId(state)).toBe("a");
    setSnapshot(state, {
      ...state.snapshot,
      agents: state.snapshot.agents.map((row) => (row.id === "a" ? { ...row, status: "waiting", elapsed: 0 } : row)),
    });
    expect(ids(state)).toEqual(["a", "b", "d", "c"]);
    expect(selectedId(state)).toBe("a");
  });

  test("a row that drops out of one snapshot is reselected when it returns", () => {
    const state = loaded();
    press(state, "j", "j");
    const full = state.snapshot;
    setSnapshot(state, { ...full, agents: full.agents.filter((row) => row.id !== "a") });
    expect(selectedId(state)).toBe("c");
    setSnapshot(state, full);
    expect(selectedId(state)).toBe("a");
  });

  test("acting on the replacement row releases the old claim", () => {
    const state = loaded();
    press(state, "j", "j");
    const full = state.snapshot;
    setSnapshot(state, { ...full, agents: full.agents.filter((row) => row.id !== "a") });
    press(state, "T");
    setSnapshot(state, full);
    expect(selectedId(state)).toBe("c");
  });

  test("each tab remembers its own selection", () => {
    const state = loaded();
    press(state, "j", "Tab", "j", "j", "Tab");
    expect(state.tab).toBe("agents");
    expect(selectedId(state)).toBe("d");
    press(state, "Shift+Tab");
    expect(selectedId(state)).toBe("w-other");
  });

  test("the index is clamped when rows disappear and survives an empty list", () => {
    const state = loaded();
    press(state, "End");
    setSnapshot(state, { agents: [agent("only")], worktrees: [], warnings: [] });
    expect(state.index).toBe(0);
    setSnapshot(state, { agents: [], worktrees: [], warnings: [] });
    expect(state.index).toBe(0);
    expect(press(state, "j", "Enter", "d", "X")).toBeNull();
    expect(state.message).toBe("Nothing selected");
  });

  test("moving the selection resets the preview scroll", () => {
    const state = loaded();
    state.preview = "1\n2\n3\n4\n5\n6\n7\n8";
    state.previewRows = 4;
    press(state, "Ctrl+u", "Ctrl+u");
    expect(state.previewScroll).toBe(4);
    press(state, "Ctrl+d");
    expect(state.previewScroll).toBe(2);
    press(state, "Ctrl+u", "Ctrl+u", "Ctrl+u", "Ctrl+u");
    expect(state.previewScroll).toBe(7);
    press(state, "j");
    expect(state.previewScroll).toBe(0);
    press(state, "Ctrl+d");
    expect(state.previewScroll).toBe(0);
  });
});

describe("effects", () => {
  test("row keys return the effect with the row captured at key time", () => {
    const state = loaded();
    const row = state.rows[0];
    for (const [name, type] of [
      ["Enter", "jump"],
      ["p", "peek"],
      ["d", "diff"],
      ["c", "commit"],
      ["m", "merge"],
      ["r", "remove"],
      ["b", "base"],
      ["g", "guide"],
      ["X", "kill"],
    ]) {
      expect(press(state, name)).toEqual({ type, row });
    }
  });

  test("worktree keys map to their own effects", () => {
    const state = loaded({ tab: "worktrees" });
    press(state, "j");
    const row = state.rows[1];
    expect(press(state, "c")).toEqual({ type: "close", row });
    expect(press(state, "r")).toEqual({ type: "remove", row });
    expect(press(state, "d")).toEqual({ type: "diff", row });
    expect(press(state, "b")).toEqual({ type: "base", row });
    expect(press(state, "a")).toEqual({ type: "add" });
    expect(press(state, "p")).toEqual({ type: "project" });
    expect(press(state, "X")).toBeNull();
    expect(press(state, "i")).toBeNull();
    expect(state.mode).toBe("normal");
  });

  test("plain keys return quit, palette, help and sweep", () => {
    const state = loaded();
    expect(press(state, "q")).toEqual({ type: "quit" });
    expect(press(state, "Ctrl+c")).toEqual({ type: "quit" });
    expect(press(state, "Esc")).toEqual({ type: "quit" });
    expect(press(state, ":")).toEqual({ type: "palette" });
    expect(press(state, "?")).toEqual({ type: "help" });
    expect(press(state, "R")).toEqual({ type: "sweep" });
  });

  test("a digit selects that row and jumps to it", () => {
    const state = loaded();
    expect(press(state, "3")).toEqual({ type: "jump", row: state.rows[2] });
    expect(state.index).toBe(2);
    expect(press(state, "9")).toBeNull();
    expect(state.index).toBe(2);
  });

  test("PR keys need a pull request", () => {
    const state = loaded();
    expect(press(state, "o")).toBeNull();
    expect(state.message).toBe("No pull request");
    const withPr = state.snapshot.agents.map((row) => (row.id === "b" ? { ...row, pr: PR } : row));
    setSnapshot(state, { ...state.snapshot, agents: withPr });
    expect(press(state, "o")).toMatchObject({ type: "openPr", row: { id: "b" } });
    expect(press(state, "O")).toMatchObject({ type: "checks", row: { id: "b" } });
    expect(state.message).toBe("");
  });

  test("the main worktree cannot be removed and a closed window cannot be closed", () => {
    const state = loaded({ tab: "worktrees" });
    expect(press(state, "r")).toBeNull();
    expect(state.message).toContain("primary checkout");
    press(state, "End");
    expect(press(state, "c")).toBeNull();
    expect(state.message).toContain("No open window");
    expect(state.message).toContain("worktree");
    expect(press(state, "W")).toEqual({ type: "warnings" });
  });

  test("Backspace goes to the last agent and recordJump toggles the pair", () => {
    const state = loaded();
    expect(press(state, "Backspace")).toBeNull();
    expect(state.message).toBe("No previous agent");
    recordJump(state, "a");
    recordJump(state, "d");
    expect(press(state, "Backspace")).toMatchObject({ type: "last", id: "a", row: { id: "a" } });
    recordJump(state, "a");
    expect(press(state, "Backspace")).toMatchObject({ type: "last", id: "d" });
    const resumed = createModel({}, preferences(state));
    setSnapshot(resumed, state.snapshot);
    expect(press(resumed, "Backspace")).toMatchObject({ type: "last", id: "d" });
    recordJump(resumed, "d");
    expect(press(resumed, "Backspace")).toMatchObject({ type: "last", id: "a" });
  });

  test("a saved last agent that no longer exists is reported, not jumped to", () => {
    const state = createModel({}, { lastId: "ghost" });
    setSnapshot(state, { agents: [agent("a")], worktrees: [], warnings: [] });
    expect(press(state, "Backspace")).toBeNull();
    expect(state.message).toBe("The previous agent is gone");
    expect(preferences(state).lastId).toBe("ghost");
  });
});

describe("input mode", () => {
  test("forwards every key and paste to the target until the exit key", () => {
    const state = loaded();
    const row = state.rows[0];
    expect(press(state, "i")).toBeNull();
    expect(state.mode).toBe("input");
    for (const name of ["q", "X", "Tab", "Ctrl+c", "Enter", "1"]) {
      expect(handleEvent(state, key(name), [])).toEqual({ type: "input", event: key(name), row });
    }
    const paste = { type: /** @type {const} */ ("paste"), text: "hello\nworld" };
    expect(handleEvent(state, paste, [])).toEqual({ type: "input", event: paste, row });
    expect(state.tab).toBe("agents");
    expect(press(state, "Esc")).toBeNull();
    expect(state.mode).toBe("normal");
    expect(press(state, "q")).toEqual({ type: "quit" });
  });

  test("a configured exit key leaves input mode and Esc is forwarded", () => {
    const state = createModel({ input_exit_key: "ctrl+Q" });
    setSnapshot(state, { agents: [agent("a")], worktrees: [], warnings: [] });
    press(state, "i");
    expect(press(state, "Esc")).toMatchObject({ type: "input", event: { key: "Esc" } });
    expect(press(state, "Ctrl+q")).toBeNull();
    expect(state.mode).toBe("normal");
  });

  test("the target stays selected and visible when a filter would hide it", () => {
    const state = loaded();
    press(state, "f", "i");
    const stalled = state.snapshot.agents.map((row) => (row.id === "b" ? { ...row, status: "stalled" } : row));
    setSnapshot(state, { ...state.snapshot, agents: stalled });
    expect(selectedId(state)).toBe("b");
    expect(press(state, "y")).toMatchObject({ type: "input", row: { id: "b", status: "stalled" } });
    press(state, "Esc");
    expect(ids(state)).not.toContain("b");
  });

  test("keys are swallowed while the target is missing and resume when it returns", () => {
    const state = loaded();
    press(state, "i");
    const full = state.snapshot;
    setSnapshot(state, { ...full, agents: full.agents.filter((row) => row.id !== "b") });
    expect(press(state, "X")).toBeNull();
    expect(press(state, "q")).toBeNull();
    expect(state.mode).toBe("input");
    expect(state.message).toBe("The input target is not available");
    setSnapshot(state, full);
    expect(press(state, "y")).toMatchObject({ type: "input", row: { id: "b" } });
    expect(selectedId(state)).toBe("b");
  });

  test("i needs an agent session", () => {
    const state = createModel();
    setSnapshot(state, { agents: [agent("a", { session: null })], worktrees: [], warnings: [] });
    expect(press(state, "i")).toBeNull();
    expect(state.mode).toBe("normal");
    expect(state.message).toBe("No agent session");
  });
});

describe("view settings", () => {
  test("T cycles through every theme and wraps", () => {
    const state = loaded();
    const seen = THEMES.map(() => {
      press(state, "T");
      return state.theme;
    });
    expect(seen).toEqual([...THEMES.slice(1), "default"]);
  });

  test("+ and - resize the preview within 10..90", () => {
    const state = loaded();
    press(state, "+", "+", "+", "+");
    expect(state.previewSize).toBe(90);
    for (let i = 0; i < 10; i += 1) press(state, "-");
    expect(state.previewSize).toBe(10);
  });

  test("x hides the tip once", () => {
    const state = loaded();
    expect(state.tip).toBe(true);
    press(state, "x");
    expect(state.tip).toBe(false);
    expect(commands(state).map((command) => command.key)).not.toContain("x");
  });

  test("preferences reflect the state", () => {
    const state = loaded();
    state.baseByProject.lane = "develop";
    state.sort = "session";
    state.worktreeSort = "age";
    press(state, "f", "F", "T", "+", "Tab");
    expect(preferences(state)).toEqual({
      sort: "session",
      worktreeSort: "age",
      agentColumns: null,
      worktreeColumns: null,
      worktreeView: "both",
      sessionOnly: true,
      hideStale: true,
      previewSize: 70,
      theme: "emberforge",
      lastId: null,
      jumpedId: null,
      baseByProject: { lane: "develop" },
    });
  });

  test("values forced by opts are not persisted until the user changes them", () => {
    const state = createModel({}, { previewSize: 30, sessionOnly: false }, { previewSize: 80, session: true });
    setSnapshot(state, { agents: [agent("a")], worktrees: [], warnings: [] });
    expect(preferences(state)).toMatchObject({ previewSize: 30, sessionOnly: false });
    press(state, "-", "F", "F");
    expect(preferences(state)).toMatchObject({ previewSize: 70, sessionOnly: true });
  });
});

describe("commands", () => {
  /**
   * @param {State} state
   * @returns {string[]}
   */
  const keys = (state) => commands(state).map((command) => command.key);

  test("agents list their keys and leave out what cannot run", () => {
    const state = loaded();
    expect(keys(state)).toEqual([
      "1-9", "Tab", "Enter", "W", "C", "d", "p", "H", "s", "F", "f", "i", "c", "m", "r", "b", "g", "X", "R",
      "Ctrl+u", "Ctrl+d", "+", "-", "/", "j", "k", "x", "T", ":", "?", "q",
    ]);
  });

  test("PR and last-agent keys appear once they apply", () => {
    const state = loaded();
    setSnapshot(state, {
      ...state.snapshot,
      agents: state.snapshot.agents.map((row) => (row.id === "b" ? { ...row, pr: PR } : row)),
    });
    recordJump(state, "a");
    recordJump(state, "d");
    expect(keys(state)).toEqual(expect.arrayContaining(["o", "O", "Backspace"]));
  });

  test("worktrees list their own keys", () => {
    const state = loaded({ tab: "worktrees" });
    expect(keys(state)).toEqual([
      "1-9", "Tab", "Enter", "W", "C", "d", "f", "a", "c", "b", "R", "s", "p",
      "Ctrl+u", "Ctrl+d", "+", "-", "/", "j", "k", "T", ":", "?", "q",
    ]);
    press(state, "j");
    expect(keys(state)).toContain("r");
    expect(commands(state).find((command) => command.key === "c")?.label).toBe("Close mux window");
  });

  test("an empty table offers no row commands", () => {
    const state = createModel();
    expect(keys(state)).toEqual(["Tab", "W", "C", "s", "F", "f", "R", "+", "-", "/", "x", "T", ":", "?", "q"]);
  });

  test("input and filter modes list only their own keys", () => {
    const state = createModel({ input_exit_key: "Ctrl+Q" });
    setSnapshot(state, { agents: [agent("a")], worktrees: [], warnings: [] });
    press(state, "/");
    expect(keys(state)).toEqual(["Enter", "Esc"]);
    press(state, "Enter", "i");
    expect(commands(state)).toEqual([{ key: "Ctrl+q", label: "Exit input mode" }]);
  });

  test("every listed key except 1-9 does something when sent back", () => {
    for (const tab of /** @type {const} */ (["agents", "worktrees"])) {
      for (const name of keys(loaded({ tab }))) {
        if (name === "1-9") continue;
        const state = loaded({ tab });
        state.preview = "line\n".repeat(100);
        press(state, "Ctrl+u");
        const before = JSON.stringify({ ...state, message: "" });
        const effect = press(state, name);
        const changed = JSON.stringify({ ...state, message: "" }) !== before;
        expect({ tab, name, acted: effect !== null || changed }).toEqual({ tab, name, acted: true });
      }
    }
  });
});

describe("mouse", () => {
  const hits = [
    { x: 0, y: 0, w: 8, h: 1, action: "tab", value: "agents" },
    { x: 9, y: 0, w: 10, h: 1, action: "tab", value: "worktrees" },
    { x: 0, y: 2, w: 40, h: 1, action: "row", value: 0 },
    { x: 0, y: 3, w: 40, h: 1, action: "row", value: 1 },
    { x: 0, y: 4, w: 40, h: 1, action: "row", value: 2 },
    { x: 0, y: 5, w: 40, h: 1, action: "row", value: 3 },
    { x: 0, y: 8, w: 40, h: 6, action: "preview" },
    { x: 0, y: 15, w: 6, h: 1, action: "key", value: "q" },
  ];

  /**
   * @param {number} x
   * @param {number} y
   * @param {"left" | "right" | "up" | "down"} [button]
   * @param {number} [time]
   * @returns {{ type: "mouse", x: number, y: number, button: "left" | "right" | "up" | "down", time: number }}
   */
  const mouse = (x, y, button = "left", time = 1000) => ({ type: "mouse", x, y, button, time });

  test("hitAt returns the topmost hit and respects edges", () => {
    const stacked = [
      { x: 0, y: 0, w: 10, h: 10, action: "preview" },
      { x: 2, y: 2, w: 3, h: 1, action: "item", value: 4 },
    ];
    expect(hitAt(stacked, { x: 2, y: 2 })).toBe(stacked[1]);
    expect(hitAt(stacked, { x: 5, y: 2 })).toBe(stacked[0]);
    expect(hitAt(stacked, { x: 10, y: 0 })).toBeUndefined();
    expect(hitAt(undefined, { x: 0, y: 0 })).toBeUndefined();
  });

  test("a click selects a row and a double click jumps to it", () => {
    const state = loaded();
    expect(handleEvent(state, mouse(3, 4), hits)).toBeNull();
    expect(state.index).toBe(2);
    expect(handleEvent(state, mouse(3, 4, "left", 1300), hits)).toEqual({ type: "jump", row: state.rows[2] });
    expect(handleEvent(state, mouse(3, 4, "left", 1400), hits)).toBeNull();
  });

  test("two slow clicks, or clicks on different rows, do not jump", () => {
    const state = loaded();
    handleEvent(state, mouse(3, 4, "left", 1000), hits);
    expect(handleEvent(state, mouse(3, 4, "left", 1500), hits)).toBeNull();
    expect(handleEvent(state, mouse(3, 5, "left", 1600), hits)).toBeNull();
    expect(state.index).toBe(3);
  });

  test("a right click selects the row and asks for its menu", () => {
    const state = loaded();
    expect(handleEvent(state, mouse(3, 5, "right"), hits)).toEqual({ type: "menu", row: state.rows[3] });
    expect(state.index).toBe(3);
  });

  test("a row hit outside the list is ignored", () => {
    const state = loaded();
    const stale = [{ x: 0, y: 0, w: 5, h: 1, action: "row", value: 99 }];
    expect(handleEvent(state, mouse(1, 0), stale)).toBeNull();
    expect(state.index).toBe(0);
  });

  test("clicking a tab switches views and a footer key runs its command", () => {
    const state = loaded();
    handleEvent(state, mouse(12, 0), hits);
    expect(state.tab).toBe("worktrees");
    expect(handleEvent(state, mouse(1, 15), hits)).toEqual({ type: "quit" });
    expect(handleEvent(state, mouse(1, 15, "right"), hits)).toBeNull();
  });

  test("the wheel moves the selection without wrapping", () => {
    const state = loaded();
    handleEvent(state, mouse(3, 3, "up"), hits);
    expect(state.index).toBe(0);
    for (let i = 0; i < 6; i += 1) handleEvent(state, mouse(3, 3, "down"), hits);
    expect(state.index).toBe(3);
  });

  test("the wheel over the preview scrolls its output", () => {
    const state = loaded();
    state.preview = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    handleEvent(state, mouse(3, 9, "up"), hits);
    handleEvent(state, mouse(3, 9, "up"), hits);
    expect(state.previewScroll).toBe(6);
    handleEvent(state, mouse(3, 9, "down"), hits);
    expect(state.previewScroll).toBe(3);
    expect(state.index).toBe(0);
  });

  test("clicks do not move the input target", () => {
    const state = loaded();
    press(state, "i");
    expect(handleEvent(state, mouse(3, 5), hits)).toBeNull();
    expect(handleEvent(state, mouse(1, 15), hits)).toBeNull();
    handleEvent(state, mouse(3, 3, "down"), hits);
    expect(selectedId(state)).toBe("b");
    expect(state.mode).toBe("input");
  });

  test("a click while filtering keeps the filter and returns to normal mode", () => {
    const state = loaded();
    press(state, "/", "a", "l");
    handleEvent(state, mouse(3, 3), hits);
    expect(state.mode).toBe("normal");
    expect(state.filter).toBe("al");
    expect(selectedId(state)).toBe("c");
  });
});
