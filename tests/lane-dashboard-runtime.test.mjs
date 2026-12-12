import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DASHBOARD_DEFAULTS } from "../scripts/lib/config.mjs";
import { defaultContext } from "../scripts/lib/context.mjs";
import { carryOver, runDashboard, runDashboardWith } from "../scripts/lib/dashboard/runtime.mjs";
import { recordJump } from "../scripts/lib/dashboard/model.mjs";
import { LaneError } from "../scripts/lib/errors.mjs";

const FAST = {
  tick: 5,
  refresh: 15,
  refreshTimeout: 400,
  preview: 10,
  inputPreview: 5,
  remotePreview: 10,
  logPreview: 10,
  previewTimeout: 60,
  selectDelay: 1,
  status: 80,
  busyNotice: 30,
  blindInput: 120,
  stuck: 60,
  save: 5,
  noticeRepeat: 10_000,
  typeahead: 1,
  exitGrace: 5,
};

const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));

/** @param {() => unknown} check @param {string} [what] */
async function until(check, what = "condition") {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** A promise a test settles by hand, to hold a service call open. */
function gate() {
  /** @type {(value?: any) => void} */
  let open = () => {};
  /** @type {(err: Error) => void} */
  let fail = () => {};
  const promise = new Promise((res, rej) => {
    open = res;
    fail = rej;
  });
  return { promise, open, fail };
}

/** The keyboard: a raw-mode stream the test types into. */
class Keyboard extends EventEmitter {
  isTTY = true;
  isRaw = false;
  flowing = false;
  /** @param {boolean} raw */
  setRawMode(raw) {
    this.isRaw = raw;
  }
  resume() {
    this.flowing = true;
  }
  pause() {
    this.flowing = false;
  }
}

/** The screen: applies the escape sequences the runtime writes, so a test reads what a user would see. */
class Display extends EventEmitter {
  isTTY = true;
  columns = 60;
  rows = 8;
  writableNeedDrain = false;
  /** @type {string[]} */
  writes = [];
  /** @type {string[]} */
  lines = [];
  /** @type {Set<string>} */
  modes = new Set(["25", "7"]);
  cursor = 0;

  /** @param {string} text */
  write(text) {
    this.writes.push(text);
    for (const [, mode, args, final, plain] of text.matchAll(/\x1b\[(\?)?([\d;]*)([A-Za-z])|([^\x1b]+)/g)) {
      if (plain !== undefined) this.lines[this.cursor] = (this.lines[this.cursor] ?? "") + plain;
      else if (mode && final === "h") this.modes.add(args);
      else if (mode && final === "l") this.modes.delete(args);
      else if (final === "H") this.cursor = Number(args.split(";")[0]) - 1;
      else if (final === "K") this.lines[this.cursor] = "";
      else if (final === "J") this.lines = [];
    }
    return true;
  }
  /** The private modes a terminal starts with: cursor shown, autowrap on, nothing else. */
  get pristine() {
    return [...this.modes].sort().join(",") === "25,7";
  }
}

/** @param {string} id @param {Record<string, unknown>} [extra] */
const row = (id, extra = {}) => ({
  id, host: "local", project: "o/r", handle: id, path: `/w/${id}`, branch: id, session: `s-${id}`, base: null, ...extra,
});

/** @param {any[]} agents @param {any[]} [worktrees] @param {string[]} [warnings] */
const snap = (agents, worktrees = [], warnings = []) => ({ agents, worktrees, warnings });

const KEYS = new Map([["\r", "Enter"], ["\x1b", "Esc"], ["\x7f", "Backspace"], ["\t", "Tab"], ["\x03", "Ctrl+c"], ["\x11", "Ctrl+q"]]);

/** @type {Array<() => Promise<unknown>>} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await /** @type {() => Promise<unknown>} */ (cleanups.pop())();
});

/**
 * Start the runtime on a fake terminal, with a small model and service fakes a test can replace.
 * @param {{ opts?: any, config?: any, prefs?: any, timing?: any, context?: any, raw?: boolean, api?: Record<string, Function> }} [setup]
 */
async function start(setup = {}) {
  const keyboard = new Keyboard();
  keyboard.isRaw = setup.raw ?? false;
  const display = new Display();
  const signals = new EventEmitter();
  /** @type {any[][]} */
  const calls = [];
  /** @type {any[]} */
  const saves = [];
  /** @type {string[]} */
  const killed = [];
  /** @type {string[]} */
  const realStderr = [];
  let exits = 0;
  /** @type {any[]} */
  let hits = [];
  /** @type {any} */
  let state;
  /** @type {(event: any) => void} */
  let emit = () => {};

  /** @type {Record<string, Function>} */
  const api = {
    refresh: async () => snap([row("a"), row("b"), row("c")], [row("w1", { session: null }), row("w2", { session: null })]),
    capture: async (/** @type {any} */ _context, /** @type {any} */ target) => `screen of ${target.id}`,
    gitLog: async (/** @type {any} */ _context, /** @type {any} */ target) => `log of ${target.id}`,
    act: async () => undefined,
    loadDiff: async (/** @type {any} */ _c, /** @type {any} */ _r, /** @type {any} */ _m, /** @type {string} */ mode) => ({
      mode, lines: Array.from({ length: 40 }, (_, i) => `line ${i}`), files: [{ path: "a.js", line: 12 }], scroll: 0, added: 1, deleted: 2,
    }),
    diffEvent: async () => null,
    openDialog: async (/** @type {any} */ model, /** @type {string} */ kind) => {
      model.dialog = { kind, title: kind, lines: [], items: ["one", "two", "three"], index: 0, footer: "" };
      return null;
    },
    dialogEvent: async (/** @type {any} */ model, /** @type {any} */ event) => {
      if (event.key === "Esc") model.dialog = null;
      return null;
    },
    ...setup.api,
  };
  /** @param {string} name */
  const logged = (name) => (/** @type {any[]} */ ...args) => {
    calls.push([name, ...args]);
    return api[name](...args);
  };

  const modules = {
    settings: {
      loadSettings: async () => ({
        config: { ...DASHBOARD_DEFAULTS, ...setup.config },
        prefs: {
          sort: "priority", worktreeSort: "natural", sessionOnly: false, hideStale: false, previewSize: 60,
          theme: "default", lastId: null, jumpedId: null, baseByProject: {}, ...setup.prefs,
        },
      }),
      saveSettings: async (/** @type {any} */ _context, /** @type {any} */ prefs) => {
        saves.push(prefs);
        if (api.save) await api.save(prefs);
      },
    },
    model: {
      createModel(/** @type {any} */ config, /** @type {any} */ prefs, /** @type {any} */ opts) {
        state = {
          config, tab: opts.tab ?? "agents", sort: prefs.sort, worktreeSort: prefs.worktreeSort,
          sessionOnly: opts.session ?? prefs.sessionOnly, hideStale: prefs.hideStale,
          previewSize: opts.previewSize ?? prefs.previewSize, theme: prefs.theme, lastId: prefs.lastId, jumpId: prefs.jumpedId,
          baseByProject: { ...prefs.baseByProject }, project: null, filter: "", mode: "normal", snapshot: null,
          rows: [], index: 0, previewScroll: 0, preview: "", message: "", loading: false, dialog: null, diff: null,
        };
        return state;
      },
      setSnapshot(/** @type {any} */ model, /** @type {any} */ snapshot) {
        model.snapshot = snapshot;
        modules.model.updateRows(model);
      },
      updateRows(/** @type {any} */ model) {
        const selected = model.rows[model.index]?.id;
        model.rows = model.snapshot?.[model.tab] ?? [];
        const index = model.rows.findIndex((/** @type {any} */ candidate) => candidate.id === selected);
        model.index = index >= 0 ? index : Math.min(model.index, Math.max(0, model.rows.length - 1));
      },
      preferences: (/** @type {any} */ model) => ({
        sort: model.sort, worktreeSort: model.worktreeSort, sessionOnly: model.sessionOnly, hideStale: model.hideStale,
        previewSize: model.previewSize, theme: model.theme, lastId: model.lastId, jumpedId: model.jumpId, baseByProject: model.baseByProject,
      }),
      recordJump,
      helpCommands: () => [{ key: "?", label: "Help" }],
      commands: () => [{ key: "q", label: "Quit" }],
      hitAt: (/** @type {any[]} */ all, /** @type {any} */ event) =>
        all.find((hit) => event.x >= hit.x && event.x < hit.x + hit.w && event.y >= hit.y && event.y < hit.y + hit.h),
      handleEvent(/** @type {any} */ model, /** @type {any} */ event) {
        calls.push(["handleEvent", event]);
        if (model.mode === "input") {
          if (event.type === "key" && event.key === model.config.input_exit_key) model.mode = "normal";
          else return { type: "input", event };
          return null;
        }
        if (event.type !== "key") return null;
        const move = { j: 1, k: -1 }[event.key];
        if (move) model.index = Math.min(model.rows.length - 1, Math.max(0, model.index + move));
        if (event.key === "i") model.mode = "input";
        if (event.key === "s") model.sort = "recency";
        if (event.key === "+") model.previewSize += 10;
        if (event.key === "Tab") {
          model.tab = model.tab === "agents" ? "worktrees" : "agents";
          modules.model.updateRows(model);
        }
        if (/^[1-9]$/.test(event.key)) {
          model.index = Number(event.key) - 1;
          return { type: "jump" };
        }
        const effects = {
          q: "quit", Enter: "jump", p: "peek", d: "diff", c: "commit", m: "merge", o: "openPr", X: "kill", a: "add",
          ":": "palette", R: "sweep", M: "menu", Backspace: "last",
        };
        return Object.hasOwn(effects, event.key) ? { type: effects[event.key] } : null;
      },
    },
    render: {
      render(/** @type {any} */ model, /** @type {number} */ width, /** @type {number} */ height) {
        if (api.render) return api.render(model, width, height);
        return {
          lines: [
            `${model.tab} ${model.rows.map((/** @type {any} */ r, /** @type {number} */ i) => (i === model.index ? `[${r.id}]` : r.id)).join(" ")}`,
            `mode=${model.mode} loading=${model.loading} size=${width}x${height}`,
            `message=${model.message}`,
            `preview=${model.preview}`,
            model.dialog ? `dialog=${model.dialog.kind} index=${model.dialog.index}` : "",
            model.diff ? `diff=${model.diff.mode} scroll=${model.diff.scroll} loading=${Boolean(model.diff.loading)}` : "",
          ],
          hits,
          pageSize: 10,
        };
      },
    },
    data: { refresh: logged("refresh") },
    metadata: { gitLog: logged("gitLog") },
    actions: { act: logged("act"), capture: logged("capture") },
    diff: { loadDiff: logged("loadDiff"), diffEvent: logged("diffEvent") },
    dialogs: { openDialog: logged("openDialog"), dialogEvent: logged("dialogEvent") },
    input: {
      createDecoder(/** @type {(event: any) => void} */ deliver) {
        emit = deliver;
        return {
          write(/** @type {Buffer | string} */ chunk) {
            for (const raw of String(chunk)) deliver({ type: "key", key: KEYS.get(raw) ?? raw, raw });
          },
          end() {},
        };
      },
    },
  };

  const context = setup.context ?? {
    cwd: "/nowhere",
    stdout: display,
    stderr: { write: (/** @type {string} */ text) => realStderr.push(text) },
    local: { exec: async () => ({ code: 128, stdout: "", stderr: "not a repository" }) },
  };
  const terminal = {
    input: keyboard,
    output: display,
    signals,
    kill: (/** @type {string} */ signal) => killed.push(signal),
    exit: () => exits++,
  };
  /** @type {{ code?: number, error?: unknown }} */
  const outcome = {};
  const running = runDashboardWith(context, setup.opts ?? {}, /** @type {any} */ (modules), terminal, { ...FAST, ...setup.timing }).then(
    (code) => {
      outcome.code = code;
    },
    (error) => {
      outcome.error = error;
    },
  );
  await until(() => state);
  cleanups.push(async () => {
    // A run the test left open ends when its keyboard closes. One already restored has no listener left.
    if (keyboard.listenerCount("end") === 0) return;
    keyboard.emit("end");
    await running;
  });

  const harness = {
    keyboard, display, signals, calls, saves, killed, realStderr, api, running, outcome,
    get state() {
      return state;
    },
    get exits() {
      return exits;
    },
    /** @param {any[]} next */
    setHits(next) {
      hits = next;
    },
    /** Type characters as the terminal would send them. */
    type: (/** @type {string} */ text) => keyboard.emit("data", Buffer.from(text)),
    /** Deliver one decoded event, for mouse and paste. */
    emit: (/** @type {any} */ event) => emit(event),
    screen: () => display.lines.join("\n"),
    /** @param {string} text */
    sees: (text) => until(() => display.lines.join("\n").includes(text), `screen to show "${text}"`),
    /** @param {string} name */
    count: (name) => calls.filter(([called]) => called === name).length,
    /** @param {string} name @returns {any[][]} */
    callsTo: (name) => calls.filter(([called]) => called === name).map(([, ...args]) => args),
    /** Wait until the first snapshot is on screen and input is accepted. */
    async ready() {
      await harness.sees("loading=false");
      await sleep(5);
      return harness;
    },
  };
  return harness;
}

describe("terminal lifecycle", () => {
  test("takes the terminal on start and gives it back on quit", async () => {
    const h = await (await start()).ready();
    expect(h.keyboard.isRaw).toBe(true);
    expect(h.keyboard.flowing).toBe(true);
    for (const mode of ["1049", "1000", "1006", "2004"]) expect(h.display.modes.has(mode)).toBe(true);
    expect(h.display.modes.has("25")).toBe(false);

    h.type("q");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
    expect(h.keyboard.isRaw).toBe(false);
    expect(h.keyboard.flowing).toBe(false);
    expect(h.display.pristine).toBe(true);
    expect(h.keyboard.listenerCount("data")).toBe(0);
    expect(h.display.listenerCount("resize")).toBe(0);
    expect(h.signals.eventNames()).toEqual([]);
  });

  test("leaves raw mode on if the terminal was already raw", async () => {
    const h = await (await start({ raw: true })).ready();
    h.type("q");
    await h.running;
    expect(h.keyboard.isRaw).toBe(true);
    expect(h.display.pristine).toBe(true);
  });

  test("Ctrl+c quits while an action hangs, and the process is told to exit", async () => {
    const stuck = gate();
    const h = await (await start({ api: { act: () => stuck.promise } })).ready();
    h.type("\r");
    await until(() => h.count("act") === 1);
    h.type("jj\x03");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
    expect(h.display.pristine).toBe(true);
    await until(() => h.exits === 1, "forced exit");
    stuck.open();
  });

  test("a clean quit with nothing in flight leaves the process to end on its own", async () => {
    const h = await (await start({ timing: { refresh: 5000, preview: 5000, logPreview: 5000 } })).ready();
    await h.sees("preview=screen of a");
    h.type("q");
    await h.running;
    await sleep(20);
    expect(h.exits).toBe(0);
  });

  test("a signal restores the terminal, saves, and then ends the process with that signal", async () => {
    const h = await (await start()).ready();
    h.type("s");
    h.signals.emit("SIGTERM");
    expect(h.display.pristine).toBe(true);
    expect(h.keyboard.isRaw).toBe(false);
    await h.running;
    expect(h.outcome).toEqual({ code: 143 });
    expect(h.saves).toEqual([{ sort: "recency" }]);
    await until(() => h.killed.length === 1);
    expect(h.killed).toEqual(["SIGTERM"]);
  });

  test("an exit or a crash elsewhere in the process still restores the terminal", async () => {
    for (const event of ["exit", "uncaughtExceptionMonitor"]) {
      const h = await (await start()).ready();
      h.signals.emit(event);
      expect(h.display.pristine).toBe(true);
      expect(h.keyboard.isRaw).toBe(false);
      expect(h.keyboard.flowing).toBe(false);
    }
  });

  test("a renderer failure restores the terminal before it is reported", async () => {
    let broken = false;
    const h = await start({
      api: {
        render: () => {
          if (broken) throw new Error("render exploded");
          return { lines: ["ok"], hits: [], pageSize: 1 };
        },
      },
    });
    await h.sees("ok");
    broken = true;
    await h.running;
    expect(/** @type {Error} */ (h.outcome.error).message).toBe("render exploded");
    expect(h.display.pristine).toBe(true);
    expect(h.keyboard.isRaw).toBe(false);
  });

  test("keys typed before the first frame are dropped, but Ctrl+c still quits", async () => {
    const early = await start({ timing: { typeahead: 40 } });
    early.type("q");
    await sleep(60);
    expect(early.outcome).toEqual({});
    expect(early.count("handleEvent")).toBe(0);

    const stopped = await start({ timing: { typeahead: 5000 } });
    stopped.type("\x03");
    await stopped.running;
    expect(stopped.outcome).toEqual({ code: 0 });
  });

  test("the keyboard closing ends the dashboard", async () => {
    const h = await (await start()).ready();
    h.keyboard.emit("end");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
    expect(h.display.pristine).toBe(true);
  });

  test("refuses to start without a terminal", async () => {
    const piped = { isTTY: false, write() {} };
    const context = { stdin: new Keyboard(), stdout: piped, stderr: piped };
    await expect(runDashboard(/** @type {any} */ (context))).rejects.toBeInstanceOf(LaneError);
  });
});

describe("rendering", () => {
  test("writes nothing when the frame did not change, and only the changed line when it did", async () => {
    const h = await (await start({ timing: { refresh: 5000, preview: 5000 } })).ready();
    await h.sees("preview=screen of a");
    const before = h.display.writes.length;
    await sleep(30);
    expect(h.display.writes.length).toBe(before);

    h.type("j");
    await h.sees("a [b] c");
    await h.sees("preview=screen of b");
    const changed = h.display.writes.slice(before).join("");
    expect(changed).toContain("\x1b[1;1H");
    expect(changed).toContain("\x1b[4;1H");
    expect(changed).not.toContain("\x1b[2;1H");
    expect(changed).not.toContain("\x1b[3;1H");
  });

  test("a resize repaints the whole screen at the new size", async () => {
    const h = await (await start()).ready();
    h.display.columns = 100;
    h.display.rows = 30;
    h.display.emit("resize");
    await h.sees("size=100x30");
    expect(h.screen()).toContain("agents [a] b c");
  });

  test("a terminal that cannot keep up gets the latest frame once it drains", async () => {
    const h = await (await start()).ready();
    h.display.writableNeedDrain = true;
    const before = h.display.writes.length;
    h.type("jj");
    await until(() => h.state.index === 2);
    await sleep(20);
    expect(h.display.writes.length).toBe(before);
    h.display.writableNeedDrain = false;
    h.display.emit("drain");
    await h.sees("a b [c]");
  });
});

describe("refresh", () => {
  test("shows each host as it answers, then the final snapshot", async () => {
    const final = gate();
    const h = await start({
      api: {
        refresh: async (/** @type {any} */ _c, /** @type {any} */ _m, /** @type {Function} */ onSnapshot) => {
          onSnapshot(snap([row("local-1")]));
          return final.promise;
        },
      },
    });
    await h.sees("[local-1]");
    expect(h.screen()).toContain("loading=true");
    final.open(snap([row("local-1"), row("far-1", { host: "far" })]));
    await h.sees("[local-1] far-1");
    await h.sees("loading=false");
  });

  test("keeps a slow host's rows on screen while a later scan has not reached it", async () => {
    let scans = 0;
    const second = gate();
    const h = await start({
      api: {
        refresh: async (/** @type {any} */ _c, /** @type {any} */ _m, /** @type {Function} */ onSnapshot) => {
          if (++scans === 1) return snap([row("near"), row("far", { host: "far" })]);
          onSnapshot(snap([row("near"), row("new")]));
          return second.promise;
        },
      },
    });
    await h.sees("[near] new far");
    second.open(snap([row("near"), row("new")]));
    await until(() => !h.screen().includes("far"), "final snapshot to replace the partial one");
  });

  test("passes the multiplexer and the chosen bases to the scan, and rescans on a timer", async () => {
    const h = await (await start({ opts: { mux: "rex" }, prefs: { baseByProject: { "o/r": "develop" } } })).ready();
    await until(() => h.count("refresh") >= 3, "periodic scans");
    const [, mux, , bases] = h.callsTo("refresh")[0];
    expect(mux).toBe("rex");
    expect(bases).toEqual({ "o/r": "develop" });
  });

  test("a failed scan is reported in the status line and the next one still runs", async () => {
    let scans = 0;
    const h = await start({
      api: {
        refresh: async () => {
          if (++scans === 1) throw new Error("ssh: \x1b[31mconnection\x07 refused\x1b]0;title\x07\r\n");
          return snap([row("a")]);
        },
      },
    });
    await h.sees("connection refused");
    expect(h.state.message).toBe("Refresh failed: ssh: connection refused");
    await h.sees("[a]");
  });

  test("shows a scan warning once, not on every rescan", async () => {
    const h = await start({ api: { refresh: async () => snap([row("a")], [], ["cannot scan 'far' (timed out)"]) }, timing: { status: 20 } });
    await h.sees("message=cannot scan 'far' (timed out)");
    await until(() => h.screen().includes("message=\n"), "the warning to expire");
    await until(() => h.count("refresh") >= 4);
    expect(h.screen()).toContain("message=\n");
  });

  test("summarizes simultaneous warnings once and lets the user reopen details", async () => {
    const h = await start({
      api: { refresh: async () => snap([], [], ["box: first", "box: second"]) },
      timing: { status: 30, noticeRepeat: 1 },
    });
    await h.sees("2 scan warnings");
    expect(h.state.message).toContain("W");
    await until(() => h.count("refresh") >= 5);
    expect(h.screen()).toContain("message=\n");
  });

  test("what a library writes to the context's streams lands in the status line, not on the terminal", async () => {
    const h = await start({
      api: {
        refresh: async (/** @type {any} */ context) => {
          context.stderr.write("Warning: cannot read settings for o/r\n");
          return snap([row("a")]);
        },
      },
    });
    await h.sees("message=Warning: cannot read settings for o/r");
    expect(h.realStderr).toEqual([]);
    expect(h.display.writes.join("")).not.toContain("Warning: cannot read settings for o/r\n");
  });
});

describe("preview", () => {
  test("follows the selection, and drops an answer for a row that is no longer selected", async () => {
    const slow = gate();
    const h = await start({
      api: {
        capture: (/** @type {any} */ _c, /** @type {any} */ target) => (target.id === "a" ? slow.promise : `screen of ${target.id}`),
      },
    });
    await until(() => h.count("capture") === 1);
    h.type("j");
    await h.sees("a [b] c");
    slow.open("late screen of a");
    await h.sees("preview=screen of b");
    await sleep(20);
    expect(h.screen()).not.toContain("late screen of a");
  });

  test("reads one preview at a time from a slow agent", async () => {
    const slow = gate();
    const h = await (await start({ api: { capture: () => slow.promise } })).ready();
    await sleep(50);
    expect(h.count("capture")).toBe(1);
    slow.open("done");
    await h.sees("preview=done");
  });

  test("shows the git log on the worktrees tab", async () => {
    const h = await (await start({ opts: { tab: "worktrees", mux: "tmux" } })).ready();
    await h.sees("preview=log of w1");
    const [, target, mux] = h.callsTo("gitLog")[0];
    expect(target.id).toBe("w1");
    expect(mux).toBe("tmux");
    expect(h.count("capture")).toBe(0);
  });

  test("a failed capture shows in the preview and does not stop the dashboard", async () => {
    const h = await start({
      api: {
        capture: async () => {
          throw new Error("pane is gone");
        },
      },
    });
    await h.sees("preview=(preview unavailable: pane is gone)");
    h.type("j");
    await h.sees("a [b] c");
  });

  test("shows the remembered preview at once when the selection returns to a row", async () => {
    const answers = { a: "screen of a", b: "screen of b" };
    const hold = gate();
    let held = false;
    const h = await start({
      api: {
        capture: async (/** @type {any} */ _c, /** @type {any} */ target) => {
          if (held) await hold.promise;
          return answers[/** @type {"a" | "b"} */ (target.id)];
        },
      },
    });
    await h.sees("preview=screen of a");
    h.type("j");
    await h.sees("preview=screen of b");
    held = true;
    await sleep(15);
    h.type("k");
    await h.sees("[a] b c");
    await h.sees("preview=screen of a");
    hold.open();
  });
});

describe("input queue and effects", () => {
  test("a key typed while a diff loads goes to the diff, not to the list", async () => {
    const loading = gate();
    const h = await (await start({ api: { loadDiff: () => loading.promise } })).ready();
    h.type("dj");
    await h.sees("diff=wip scroll=0 loading=true");
    expect(h.count("diffEvent")).toBe(0);
    loading.open({ mode: "wip", lines: ["x"], files: [], scroll: 0, added: 0, deleted: 0 });
    await until(() => h.count("diffEvent") === 1);
    expect(h.callsTo("diffEvent")[0][4]).toMatchObject({ key: "j" });
    expect(h.state.index).toBe(0);
  });

  test("keys typed blind during a long action are dropped", async () => {
    const slow = gate();
    const h = await (await start({ api: { act: () => slow.promise }, config: { close_on_jump: false } })).ready();
    h.type("\r");
    await until(() => h.count("act") === 1);
    await h.sees("message=Working… Ctrl+c quits");
    h.type("jjq");
    await sleep(150);
    slow.open();
    await until(() => !h.screen().includes("Working…"));
    await sleep(20);
    expect(h.state.index).toBe(0);
    expect(h.outcome).toEqual({});
  });

  test("a jump closes the dashboard and remembers where it went", async () => {
    const h = await (await start({ opts: { mux: "rex" } })).ready();
    h.type("2");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
    const [, mux, action, target] = h.callsTo("act")[0];
    expect([mux, action, target.id]).toEqual(["rex", "jump", "b"]);
    expect(h.saves).toEqual([{ jumpedId: "b" }]);
  });

  test("the next jump makes the previous target the one to return to", async () => {
    const h = await (await start({ prefs: { jumpedId: "b" } })).ready();
    h.type("3");
    await h.running;
    expect(h.saves).toEqual([{ lastId: "b", jumpedId: "c" }]);
  });

  test("with close_on_jump off the dashboard stays open and shows what the action reported", async () => {
    const h = await (await start({ config: { close_on_jump: false }, api: { act: async () => "Focused b" } })).ready();
    h.type("2");
    await h.sees("message=Focused b");
    expect(h.outcome).toEqual({});
  });

  test("the last-agent key jumps to the remembered row from either tab", async () => {
    const h = await (await start({ prefs: { lastId: "c" }, opts: { tab: "worktrees" } })).ready();
    h.type("\x7f");
    await h.running;
    expect(h.callsTo("act")[0].slice(2).map((arg) => arg.id ?? arg)).toEqual(["jump", "c", {}]);
  });

  test("the last-agent key says so when the row is gone", async () => {
    const h = await (await start({ prefs: { lastId: "zzz" } })).ready();
    h.type("\x7f");
    await h.sees("message=The last agent is no longer available");
    expect(h.count("act")).toBe(0);
  });

  test("a failed action is reported and the dashboard carries on", async () => {
    const h = await start({
      api: {
        act: async () => {
          throw new Error("lane b has no window");
        },
      },
    });
    await h.ready();
    h.type("p");
    await h.sees("message=peek: lane b has no window");
    h.type("j");
    await h.sees("a [b] c");
  });

  test("an action with no row selected says so", async () => {
    const h = await start({ api: { refresh: async () => snap([]) } });
    await h.sees("loading=false");
    await sleep(5);
    h.type("\r");
    await h.sees("message=Nothing is selected");
    expect(h.count("act")).toBe(0);
  });

  test("commit and merge send the configured text to the selected agent", async () => {
    const h = await (await start({ config: { commit: "Commit it" } })).ready();
    h.type("jcm");
    await until(() => h.count("act") === 2);
    expect(h.callsTo("act").map(([, , action, target, options]) => [action, target.id, options])).toEqual([
      ["send", "b", { text: "Commit it" }],
      ["send", "b", { text: "!lane merge" }],
    ]);
    await h.sees("message=Sent the merge prompt to b");
  });

  test("a status message clears after a while", async () => {
    const h = await start({ api: { refresh: async () => snap([]) }, timing: { status: 30 } });
    await h.sees("loading=false");
    await sleep(5);
    h.type("\r");
    await h.sees("message=Nothing is selected");
    await until(() => h.screen().includes("message=\n"), "the message to clear");
  });
});

describe("input mode", () => {
  test("forwards keys and pastes to the selected agent in the order typed", async () => {
    const sent = [];
    const h = await start({
      api: {
        act: async (/** @type {any} */ _c, /** @type {any} */ _m, /** @type {string} */ action, /** @type {any} */ target, /** @type {any} */ options) => {
          await sleep(sent.length === 0 ? 20 : 1);
          sent.push([action, target.id, options.event.key ?? options.event.text]);
        },
      },
    });
    await h.ready();
    h.type("jihi\r");
    h.emit({ type: "paste", text: "pasted text" });
    await until(() => sent.length === 4);
    expect(sent).toEqual([
      ["input", "b", "h"],
      ["input", "b", "i"],
      ["input", "b", "Enter"],
      ["input", "b", "pasted text"],
    ]);
  });

  test("Ctrl+c goes to the agent, and the exit key returns to the list", async () => {
    const h = await (await start({ config: { input_exit_key: "Ctrl+q" } })).ready();
    h.type("i\x03\x1b");
    await until(() => h.count("act") === 2);
    expect(h.callsTo("act").map(([, , , , options]) => options.event.key)).toEqual(["Ctrl+c", "Esc"]);
    expect(h.outcome).toEqual({});
    h.type("\x11");
    await h.sees("mode=normal");
    h.type("\x03");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
  });

  test("Ctrl+c quits from input mode when the dashboard is stuck on a send", async () => {
    const stuck = gate();
    const h = await (await start({ api: { act: () => stuck.promise } })).ready();
    h.type("ix");
    await until(() => h.count("act") === 1);
    await sleep(80);
    h.type("\x03");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
    stuck.open();
  });

  test("pauses when the agent disappears and never treats typed input as dashboard commands", async () => {
    let agents = [row("a"), row("b")];
    const h = await (await start({ api: { refresh: async () => snap(agents) } })).ready();
    h.type("i");
    await h.sees("mode=input");
    agents = [row("b")];
    await h.sees("message=Input paused: the selected agent is unavailable");
    h.type("qx");
    await sleep(20);
    expect(h.count("act")).toBe(0);
    expect(h.state.mode).toBe("input");
    expect(h.outcome).toEqual({});
    h.type("\x1b");
    await h.sees("mode=normal");
  });

  test("polls the preview faster while typing to an agent", async () => {
    const h = await (await start({ timing: { preview: 5000, inputPreview: 2 } })).ready();
    await h.sees("preview=screen of a");
    const idle = h.count("capture");
    h.type("ix");
    await until(() => h.count("capture") >= idle + 5, "fast preview polling");
  });
});

describe("dialogs", () => {
  test("a destructive key only opens its dialog, and the dialog then owns the keyboard", async () => {
    const h = await (await start({ opts: { mux: "herdr" } })).ready();
    h.type("jX");
    await h.sees("dialog=kill index=0");
    expect(h.count("act")).toBe(0);
    const handled = h.count("handleEvent");
    h.type("jy");
    await until(() => h.count("dialogEvent") === 2);
    expect(h.count("handleEvent")).toBe(handled);
    expect(h.callsTo("dialogEvent").map(([, event]) => event.key)).toEqual(["j", "y"]);

    const [model, kind, services] = h.callsTo("openDialog")[0];
    expect(model).toBe(h.state);
    expect(kind).toBe("kill");
    expect(services.mux).toBe("herdr");
    expect(services.commands()).toEqual([{ key: "q", label: "Quit" }]);
    await services.act("kill", row("b"), { force: true });
    expect(h.callsTo("act")[0].slice(1)).toEqual(["herdr", "kill", row("b"), { force: true }]);
    services.progress("Removing 2 of 5");
    await h.sees("message=Removing 2 of 5");
  });

  test("Ctrl+c quits from inside a dialog", async () => {
    const h = await (await start()).ready();
    h.type(":");
    await h.sees("dialog=palette");
    h.type("\x03");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
  });

  test("a command chosen in the palette runs as if its key had been typed", async () => {
    const h = await start({
      api: {
        dialogEvent: async (/** @type {any} */ model) => {
          model.dialog = null;
          return { type: "key", key: "j" };
        },
      },
    });
    await h.ready();
    h.type(":\r");
    await h.sees("a [b] c");
  });

  test("a dialog can ask for a rescan and for the rows to be rebuilt", async () => {
    let answer = { type: "refresh" };
    const h = await start({
      timing: { refresh: 5000 },
      api: {
        dialogEvent: async (/** @type {any} */ model) => {
          model.dialog = null;
          model.tab = "worktrees";
          return answer;
        },
      },
    });
    await h.ready();
    expect(h.count("refresh")).toBe(1);
    h.type("X\r");
    await until(() => h.count("refresh") === 2, "rescan after the dialog");

    answer = { type: "updateRows" };
    h.state.tab = "agents";
    h.type("X\r");
    await h.sees("worktrees [w1] w2");
  });

  test("the wheel moves the selection, a footer key runs, and a click outside closes a menu", async () => {
    const h = await (await start()).ready();
    h.setHits([{ x: 0, y: 7, w: 5, h: 1, action: "key", value: "y" }]);
    h.type("M");
    await h.sees("dialog=menu");
    h.emit({ type: "mouse", x: 3, y: 3, button: "down" });
    h.emit({ type: "mouse", x: 3, y: 3, button: "up" });
    h.emit({ type: "mouse", x: 2, y: 7, button: "left" });
    h.emit({ type: "mouse", x: 2, y: 7, button: "right" });
    h.emit({ type: "mouse", x: 30, y: 2, button: "left" });
    await until(() => !h.state.dialog);
    expect(h.callsTo("dialogEvent").map(([, event]) => event.key)).toEqual(["Down", "Up", "y", "Esc"]);
  });

  test("a click on an item chooses it in a picker, toggles it in a sweep, and only selects it when adding", async () => {
    const h = await (await start()).ready();
    h.setHits([{ x: 0, y: 4, w: 20, h: 1, action: "item", value: 2 }]);
    const click = { type: "mouse", x: 1, y: 4, button: "left" };
    /** @param {string} key */
    const clickIn = async (key) => {
      const before = h.count("dialogEvent");
      h.type(key);
      await until(() => h.state.dialog);
      h.emit(click);
      await sleep(15);
      const keys = h.callsTo("dialogEvent").slice(before).map(([, event]) => event.key);
      const index = h.state.dialog.index;
      h.type("\x1b");
      await until(() => !h.state.dialog);
      return { keys, index };
    };
    expect(await clickIn(":")).toEqual({ keys: ["Enter"], index: 2 });
    expect(await clickIn("R")).toEqual({ keys: [" "], index: 2 });
    expect(await clickIn("a")).toEqual({ keys: [], index: 2 });
    expect(h.count("act")).toBe(0);
  });

  test("a dialog that fails to open is reported", async () => {
    const h = await start({
      api: {
        openDialog: async () => {
          throw new Error("gh is not installed");
        },
      },
    });
    await h.ready();
    h.type("a");
    await h.sees("message=add: gh is not installed");
    expect(h.state.dialog).toBeNull();
  });
});

describe("diff view", () => {
  test("opens for the selected row and keeps that row when the list changes underneath", async () => {
    let agents = [row("a"), row("b", { base: "develop" })];
    const h = await (await start({ opts: { mux: "rex" }, api: { refresh: async () => snap(agents) } })).ready();
    h.type("jd");
    await h.sees("diff=wip scroll=0 loading=false");
    const [, target, mux, mode, base] = h.callsTo("loadDiff")[0];
    expect([target.id, mux, mode, base]).toEqual(["b", "rex", "wip", "develop"]);

    agents = [row("a")];
    await until(() => h.state.rows.length === 1);
    h.type("y");
    await until(() => h.count("diffEvent") === 1);
    const [, eventRow, eventMux, diff, event, pageSize, eventBase] = h.callsTo("diffEvent")[0];
    expect([eventRow.id, eventMux, event.key, pageSize, eventBase]).toEqual(["b", "rex", "y", 10, "develop"]);
    expect(diff).toBe(h.state.diff);
    expect(h.count("handleEvent")).toBe(2);
  });

  test("the chosen base of the project wins over the row's own", async () => {
    const h = await (await start({ prefs: { baseByProject: { "o/r": "release" } } })).ready();
    h.type("d");
    await until(() => h.count("loadDiff") === 1);
    expect(h.callsTo("loadDiff")[0][4]).toBe("release");
  });

  test("the wheel scrolls within the diff, and a click on a file jumps to it", async () => {
    const h = await (await start()).ready();
    h.setHits([{ x: 0, y: 2, w: 10, h: 1, action: "file", value: 12 }]);
    h.type("d");
    await h.sees("diff=wip scroll=0 loading=false");
    h.emit({ type: "mouse", x: 20, y: 3, button: "up" });
    await h.sees("scroll=0");
    h.emit({ type: "mouse", x: 20, y: 3, button: "down" });
    await h.sees("scroll=3");
    h.emit({ type: "mouse", x: 1, y: 2, button: "left" });
    await h.sees("scroll=12");
    for (let i = 0; i < 12; i++) h.emit({ type: "mouse", x: 20, y: 3, button: "down" });
    await h.sees("scroll=30");
    expect(h.count("diffEvent")).toBe(0);
  });

  test("a click on a footer command sends its key to the diff", async () => {
    const h = await (await start()).ready();
    h.setHits([{ x: 0, y: 7, w: 6, h: 1, action: "key", value: "Tab" }]);
    h.type("d");
    await h.sees("diff=wip scroll=0 loading=false");
    h.emit({ type: "mouse", x: 2, y: 7, button: "left" });
    await until(() => h.count("diffEvent") === 1);
    expect(h.callsTo("diffEvent")[0][4]).toEqual({ type: "key", key: "Tab", raw: "" });
  });

  test("runs what the diff asks for: comment, commit, help, close and quit", async () => {
    /** @type {any[]} */
    const answers = [{ type: "send", text: "please add a test" }, { type: "commit" }, { type: "help" }];
    const h = await (await start({ api: { diffEvent: async () => answers.shift() ?? null } })).ready();
    h.type("jd");
    await h.sees("diff=wip");
    h.type("oc?");
    await h.sees("dialog=help");
    expect(h.callsTo("act").map(([, , action, target, options]) => [action, target.id, options.text])).toEqual([
      ["send", "b", "please add a test"],
      ["send", "b", DASHBOARD_DEFAULTS.commit],
    ]);
    h.type("\x1b");
    await until(() => !h.state.dialog);

    answers.push({ type: "closeDiff" });
    h.type("q");
    await until(() => h.state.diff === null);
    expect(h.outcome).toEqual({});

    h.type("d");
    await h.sees("diff=wip");
    answers.push({ type: "quit" });
    h.type("x");
    await h.running;
    expect(h.outcome).toEqual({ code: 0 });
  });

  test("a diff that fails to load is reported and the list comes back", async () => {
    const h = await start({
      api: {
        loadDiff: async () => {
          throw new Error("git diff failed");
        },
      },
    });
    await h.ready();
    h.type("d");
    await h.sees("message=diff: git diff failed");
    expect(h.state.diff).toBeNull();
    h.type("j");
    await h.sees("a [b] c");
  });

  test("the preview is not polled while a diff covers it", async () => {
    const h = await (await start()).ready();
    h.type("d");
    await h.sees("diff=wip scroll=0 loading=false");
    await sleep(15);
    const before = h.count("capture");
    await sleep(40);
    expect(h.count("capture")).toBe(before);
  });
});

describe("--diff", () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(async () => {
    while (dirs.length > 0) await rm(/** @type {string} */ (dirs.pop()), { recursive: true, force: true });
  });

  /** @param {boolean} repository */
  async function workdir(repository) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lane-dashboard-runtime-")));
    dirs.push(dir);
    const context = defaultContext({ cwd: dir, dirs: { config: join(dir, "config"), state: join(dir, "state") } });
    if (repository) {
      for (const argv of [["init", "-q", "-b", "topic", dir], ["-C", dir, "commit", "-q", "--allow-empty", "-m", "start"]]) {
        const res = await context.local.exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...argv]);
        if (res.code !== 0) throw new Error(res.stderr);
      }
      await writeFile(join(dir, "note.txt"), "wip\n");
    }
    // Git reports the worktree with forward slashes, on Windows too, and so do scanned rows.
    return { dir: dir.replaceAll("\\", "/"), context: { ...context, stdout: null, stderr: { write() {} } } };
  }

  test("opens the working directory's uncommitted changes when no agent runs there", async () => {
    const { dir, context } = await workdir(true);
    const h = await start({ opts: { diff: true }, context });
    await h.sees("diff=wip scroll=0 loading=false");
    const [, target, , mode] = h.callsTo("loadDiff")[0];
    expect(mode).toBe("wip");
    expect(target).toMatchObject({ host: "local", path: dir, cwd: dir, branch: "topic", session: null, lane: null });
  });

  test("hands the diff to the agent's row once the scan finds one for that worktree", async () => {
    const { dir, context } = await workdir(true);
    const scanned = gate();
    const h = await start({ opts: { diff: true }, context, api: { refresh: () => scanned.promise } });
    await h.sees("diff=wip scroll=0 loading=false");
    scanned.open(snap([row("other"), row("here", { path: `${dir}/` })], [row("wt-here", { path: dir, session: null })]));
    await h.sees("other [here]");
    h.type("c");
    await until(() => h.count("diffEvent") === 1);
    expect(h.callsTo("diffEvent")[0][1].id).toBe("here");
  });

  test("keeps looking for the agent after the first partial worktree scan", async () => {
    const { dir, context } = await workdir(true);
    const worktrees = [row("tree", { path: dir, session: null })];
    let agents = [row("other")];
    const h = await start({
      opts: { diff: true }, context, api: { refresh: async () => snap(agents, worktrees) },
    });
    await h.sees("diff=wip scroll=0 loading=false");
    await h.sees("loading=false size=");
    agents = [row("other"), row("late", { path: dir })];
    await h.sees("other [late]");
    h.type("c");
    await until(() => h.count("diffEvent") === 1);
    expect(h.callsTo("diffEvent")[0][1].id).toBe("late");
  });

  test("says so outside a git worktree and shows the list", async () => {
    const { context } = await workdir(false);
    const h = await start({ opts: { diff: true }, context });
    await h.sees("message=--diff needs a git worktree, and this directory is not in one");
    expect(h.state.diff).toBeNull();
    expect(h.count("loadDiff")).toBe(0);
  });
});

describe("preferences", () => {
  test("saves only what the user changed, soon after the change", async () => {
    const h = await (await start()).ready();
    h.type("s");
    await until(() => h.saves.length === 1);
    expect(h.saves).toEqual([{ sort: "recency" }]);
    h.type("+");
    await until(() => h.saves.length === 2);
    expect(h.saves[1]).toEqual({ previewSize: 70 });
  });

  test("a size given on the command line is not saved as a preference", async () => {
    const h = await (await start({ opts: { previewSize: 20, session: true } })).ready();
    h.type("s");
    await until(() => h.saves.length === 1);
    h.type("q");
    await h.running;
    expect(h.saves).toEqual([{ sort: "recency" }]);
  });

  test("a change made just before quitting is saved before the dashboard returns", async () => {
    const h = await (await start({ timing: { save: 5000 } })).ready();
    h.type("sq");
    await h.running;
    expect(h.saves).toEqual([{ sort: "recency" }]);
  });

  test("a failed save is reported once and does not stop the dashboard", async () => {
    const h = await start({
      api: {
        save: async () => {
          throw new Error("cannot save dashboard settings to /state/dashboard.json: EACCES");
        },
      },
    });
    await h.ready();
    h.type("s");
    await h.sees("message=cannot save dashboard settings to /state/dashboard.json: EACCES");
    h.type("j");
    await h.sees("a [b] c");
    expect(h.saves.length).toBe(1);
  });
});

describe("carryOver", () => {
  test("adds the previous rows of hosts the partial snapshot has not reached", () => {
    const previous = snap([row("a"), row("far-a", { host: "far" })], [row("w", { host: "far" }), row("x", { host: "gone" })]);
    const partial = snap([row("a2")], [row("w2")], ["slow"]);
    expect(carryOver(partial, previous)).toEqual(
      snap([row("a2"), row("far-a", { host: "far" })], [row("w2"), row("w", { host: "far" }), row("x", { host: "gone" })], ["slow"]),
    );
    expect(carryOver(partial, null)).toBe(partial);
  });
});
