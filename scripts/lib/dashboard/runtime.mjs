import { basename } from "node:path";
import { normalizeGitPath } from "../git.mjs";
import { LaneError } from "../errors.mjs";
import { projectOf } from "../lanes.mjs";
import { detectMux } from "../drivers/select.mjs";
import { monochrome } from "./agent-icon.mjs";
import { loadRexArt } from "./rex-art.mjs";
import { agentImages } from "./agent-images.mjs";
import { openPrompts, PROMPT_SERVICES, promptEvent, reconcilePin, selectedPrompt } from "./prompt-overlay.mjs";
import { loadSettings, saveSettings } from "./settings.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {Record<string, any>} Row A dashboard row, as `data.mjs` builds it
 * @typedef {{ worktrees: Row[], agents: Row[], warnings: string[] }} Snapshot
 * @typedef {{ type: "key", key: string, raw: string }
 *   | { type: "paste", text: string }
 *   | { type: "mouse", x: number, y: number, button: "left" | "right" | "up" | "down" }} InputEvent
 * @typedef {{ type: string, row?: Row, event?: InputEvent, key?: string, text?: string }} Effect
 * @typedef {{ x: number, y: number, w: number, h: number, iconX?: number, action: string, value?: any }} Hit
 * @typedef {{ tab?: "agents" | "worktrees", session?: boolean, diff?: boolean, previewSize?: number, mux?: string }} DashboardOpts
 */

/**
 * The sibling modules the runtime drives. `runDashboard` loads the real ones, and a test passes its own.
 *
 * @typedef {object} Modules
 * @property {typeof loadRexArt} [loadRexArt]
 * @property {{ loadSettings: Function, saveSettings: Function }} settings
 * @property {{ createModel: Function, setSnapshot: Function, updateRows: Function, preferences: Function, recordJump: Function, helpCommands: Function, commands: Function, handleEvent: Function, hitAt: Function }} model
 * @property {{ render: (state: any, width: number, height: number) => { lines: string[], hits: Hit[], pageSize: number } }} render
 * @property {{ refresh: Function }} data
 * @property {{ gitLog: Function }} metadata
 * @property {{ act: Function, capture: Function }} actions
 * @property {{ loadDiff: Function, diffEvent: Function }} diff
 * @property {{ openDialog: Function, dialogEvent: Function }} dialogs
 * @property {{ createDecoder: (emit: (event: InputEvent) => void) => { write(chunk: Buffer | string): void, end(): void } }} input
 * @property {typeof PROMPT_SERVICES} [prompts] prompt history services, when not the real ones
 */

/**
 * The terminal and the process, as the runtime uses them.
 *
 * @typedef {object} Terminal
 * @property {any} input Keyboard stream in raw mode
 * @property {any} output Screen stream, with `columns`, `rows` and a `resize` event
 * @property {{ on: Function, off: Function }} signals Emits process signals, `exit` and `uncaughtExceptionMonitor`
 * @property {(signal: string) => void} kill Ends this process with the signal's default action
 * @property {() => void} exit Ends this process with the exit code already set
 */

/** Milliseconds. A test passes shorter ones. */
export const TIMING = Object.freeze({
  tick: 250,
  refresh: 5000,
  refreshTimeout: 60_000,
  preview: 500,
  inputPreview: 100,
  remotePreview: 1000,
  logPreview: 5000,
  previewTimeout: 15_000,
  selectDelay: 40,
  status: 5000,
  busyNotice: 400,
  blindInput: 1500,
  stuck: 2000,
  save: 200,
  noticeRepeat: 60_000,
  typeahead: 20,
  exitGrace: 100,
});

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[2J";
const LEAVE = "\x1b[?2026l\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l";
const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const WHEEL_LINES = 3;
const MAX_QUEUE = 256;
const MAX_REMEMBERED = 64;
const BUSY = "Working… Ctrl+c quits";

const DIALOG_KINDS = ["help", "warnings", "columns", "palette", "menu", "kill", "close", "remove", "sweep", "add", "base", "project", "sort"];
const NEEDS_ROW = new Set(["jump", "peek", "input", "commit", "merge", "send", "openPr", "checks", "guide", "diff", "prompts"]);
/**
 * The key a click on a dialog item stands for. A kind left out only moves the selection,
 * so a click can never confirm a dialog that creates or removes something.
 */
const ITEM_CLICK_KEYS = { menu: "Enter", palette: "Enter", project: "Enter", base: "Enter", sort: "Enter", sweep: " ", columns: " " };

/** @param {string} key @returns {InputEvent} */
const keyEvent = (key) => ({ type: "key", key, raw: "" });

/** @param {unknown} err */
const messageOf = (err) => (err instanceof Error ? err.message : String(err));

/**
 * One line of plain text for the status line, from text that may hold terminal controls.
 * @param {unknown} text
 */
const plain = (text) =>
  String(text)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, 400);

/** @param {Row} row */
const labelOf = (row) => row.handle ?? row.branch ?? row.path;

/** @param {string} path */
function localPathKey(path) {
  const normalized = normalizeGitPath(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Add the rows of hosts a partial snapshot has not reached yet, so those rows stay on screen until
 * the scan gets to their host.
 *
 * @param {Snapshot} partial
 * @param {Snapshot | null | undefined} previous
 * @returns {Snapshot}
 */
export function carryOver(partial, previous) {
  if (!previous) return partial;
  const reached = new Set([...partial.worktrees, ...partial.agents].map((row) => row.host));
  /** @param {Row[]} rows */
  const pending = (rows) => rows.filter((row) => !reached.has(row.host));
  return {
    ...partial,
    warnings: [...new Set([...(previous.warnings ?? []), ...(partial.warnings ?? [])])],
    worktrees: [...partial.worktrees, ...pending(previous.worktrees)],
    agents: [...partial.agents, ...pending(previous.agents)],
  };
}

/**
 * Writes frames to the terminal, sending only the lines that changed since the last frame.
 * @param {any} output
 */
function createScreen(output) {
  const icons = new Map();
  const images = agentImages(icons);
  /** @type {string[]} */
  let shown = [];
  return {
    icons,
    size: () => ({ width: Math.max(1, output.columns || 80), height: Math.max(1, output.rows || 24) }),
    enter() {
      shown = [];
      output.write(images.clear() + ENTER);
    },
    leave: () => output.write(images.clear() + LEAVE),
    /** Forget the last frame, so the next one repaints every line. */
    invalidate() {
      shown = [];
      output.write(images.clear() + "\x1b[2J");
    },
    /** @param {string[]} lines @param {number} height @param {Hit[]} hits @param {Row[]} rows */
    paint(lines, height, hits, rows) {
      const dirty = new Set();
      let out = "";
      for (let y = 0; y < height; y++) {
        const line = lines[y] ?? "";
        if (line === shown[y]) continue;
        dirty.add(y);
        shown[y] = line;
        // Erase before writing: after a full-width line the cursor sits on the last column,
        // and erasing from there would take the last character with it.
        out += `\x1b[${y + 1};1H\x1b[0m\x1b[2K${line}`;
      }
      out += images.paint(hits, rows, dirty);
      if (out) output.write(`\x1b[?2026h${out}\x1b[0m\x1b[?2026l`);
    },
  };
}

/**
 * Run the interactive dashboard on the terminal until the user quits, a jump closes it, or a
 * signal ends it. The terminal is restored on every way out.
 *
 * Work still running at exit, such as a scan of a slow host, is abandoned: the process exits
 * shortly after this resolves.
 *
 * @param {Context} context
 * @param {DashboardOpts} [opts]
 * @returns {Promise<number>} exit code
 */
export async function runDashboard(context, opts = {}) {
  const input = context.stdin ?? process.stdin;
  const output = /** @type {any} */ (context.stdout);
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    throw new LaneError("error", "the interactive dashboard needs a terminal; pass --json for a snapshot");
  }
  const [model, render, data, metadata, actions, diff, dialogs, decoder] = await Promise.all([
    import("./model.mjs"),
    import("./render.mjs"),
    import("./data.mjs"),
    import("./metadata.mjs"),
    import("./actions.mjs"),
    import("./diff.mjs"),
    import("./dialogs.mjs"),
    import("./input.mjs"),
  ]);
  return runDashboardWith(
    context,
    opts,
    { loadRexArt, settings: { loadSettings, saveSettings }, model, render, data, metadata, actions, diff, dialogs, input: decoder },
    {
      input,
      output,
      signals: process,
      kill: (signal) => process.kill(process.pid, signal),
      exit: () => process.exit(),
    },
  );
}

/**
 * `runDashboard` with its modules, terminal and timing passed in.
 *
 * @param {Context} context
 * @param {DashboardOpts} opts
 * @param {Modules} modules
 * @param {Terminal} terminal
 * @param {Partial<typeof TIMING>} [timing]
 * @returns {Promise<number>}
 */
export async function runDashboardWith(context, opts, modules, terminal, timing = {}) {
  const t = { ...TIMING, ...timing };
  const { input, output } = terminal;
  const { model } = modules;
  const prompts = modules.prompts ?? PROMPT_SERVICES;
  const mux = opts.mux;
  const screen = createScreen(output);

  const { config, prefs } = await modules.settings.loadSettings(context);
  const state = model.createModel(config, prefs, opts);
  let displayMux;
  try {
    displayMux = detectMux(context.env);
  } catch {}
  state.agentShortcodes = [displayMux, mux].some(id => id === "herdr" || id === "tuios");
  state.loading = true;

  /** @type {(code: number) => void} */
  let resolve;
  /** @type {(err: unknown) => void} */
  let reject;
  const done = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  let closed = false;
  let restored = false;
  let accepting = false;
  /** Service calls that have not settled. Any left at exit would keep the process alive. */
  let inFlight = 0;
  /** @type {{ hits: Hit[], pageSize: number }} */
  let frame = { hits: [], pageSize: 0 };

  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const timers = new Set();
  /**
   * A timer that dies with the dashboard.
   * @param {number} ms @param {() => void} fn
   * @returns {ReturnType<typeof setTimeout> | null}
   */
  function later(ms, fn) {
    if (closed) return null;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!closed) fn();
    }, ms);
    timers.add(timer);
    return timer;
  }
  /** @param {ReturnType<typeof setTimeout> | null | undefined} timer */
  function cancel(timer) {
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(timer);
  }

  /**
   * Run one service call. A throw becomes a rejection, and the call counts as in flight until it settles.
   * @template T
   * @param {() => T | Promise<T>} work
   * @returns {Promise<T>}
   */
  function call(work) {
    inFlight++;
    return Promise.resolve()
      .then(work)
      .finally(() => {
        inFlight--;
      });
  }


  /** @param {unknown} text */
  function say(text) {
    state.message = plain(text);
    requestRender();
  }

  /** @type {Map<string, number>} */
  const noticed = new Map();
  /**
   * Show a warning, but not again for a while. A scan repeats every few seconds, and so would its warnings.
   * After the terminal is restored the warning goes to the real stderr.
   * @param {unknown} text
   */
  function notice(text) {
    const line = plain(text);
    if (!line) return;
    if (restored) return void context.stderr.write(`Warning: ${line}\n`);
    if (Date.now() - (noticed.get(line) ?? -Infinity) < t.noticeRepeat) return;
    if (noticed.size >= MAX_REMEMBERED) noticed.clear();
    noticed.set(line, Date.now());
    say(line);
  }

  // Libraries report through the context's streams. On the real ones that would paint over the frame.
  const captured = {
    /** @param {string} text */
    write(text) {
      // Work abandoned at exit may still report. Nobody is watching a status line by then.
      if (restored) return;
      for (const line of String(text).split("\n")) notice(line);
    },
  };
  /** @type {Context} */
  const quiet = { ...context, stdout: captured, stderr: captured };


  let renderQueued = false;
  let awaitingDrain = false;
  function requestRender() {
    if (closed || renderQueued) return;
    renderQueued = true;
    setImmediate(flush);
  }

  function flush() {
    renderQueued = false;
    if (closed) return;
    if (output.writableNeedDrain) {
      // A slow terminal gets the latest frame once it catches up, not every frame in between.
      if (!awaitingDrain) {
        awaitingDrain = true;
        output.once("drain", () => {
          awaitingDrain = false;
          requestRender();
        });
      }
      return;
    }
    try {
      settle();
      const { width, height } = screen.size();
      state.agentArt = monochrome(state) ? undefined : screen.icons;
      const { lines, hits, pageSize } = modules.render.render(state, width, height);
      frame = { hits, pageSize };
      state.pageSize = pageSize;
      state.previewRows = Math.max(1, (hits.find(hit => hit.action === "preview")?.h ?? 2) - 2);
      screen.paint(lines, height, hits, state.rows);
    } catch (err) {
      finish(1, err);
    }
  }

  /** @returns {Row | undefined} */
  const currentRow = () => state.rows[state.index];

  let shownMessage = "";
  /** @type {ReturnType<typeof setTimeout> | null} */
  let messageTimer = null;
  /** @type {string | null} */
  let inputTarget = null;

  /**
   * Keys typed for one agent must never reach the agent that took its place in the list,
   * so a missing target suspends forwarding until it returns or the user exits input mode.
   * @returns {boolean} whether keys may go to the selected row
   */
  function holdInputTarget() {
    if (state.mode !== "input") {
      inputTarget = null;
      return false;
    }
    const id = currentRow()?.id ?? null;
    inputTarget ??= id;
    if (id !== null && id === inputTarget) return true;
    state.message = "Input paused: the selected agent is unavailable";
    return false;
  }

  /**
   * React to what the model changed. The model mutates its state in place and reports nothing,
   * so every reaction to a change lives here and runs before each frame.
   */
  function settle() {
    holdInputTarget();
    reconcilePin(state);
    const row = currentRow();
    const key = row ? `${state.tab}\0${row.id}` : "";
    if (key !== preview.key) {
      preview.key = key;
      state.preview = previews.get(key) ?? "";
      schedulePreview(t.selectDelay);
    }

    if (state.message !== shownMessage) {
      shownMessage = state.message;
      cancel(messageTimer);
      messageTimer = shownMessage
        ? later(t.status, () => {
            if (state.message !== shownMessage) return;
            state.message = "";
            requestRender();
          })
        : null;
    }

    if (!saveTimer && Object.keys(changedPrefs()).length > 0) saveTimer = later(t.save, persist);
  }


  const currentPrefs = () => model.preferences(state);
  // Starts from the opening state, so a flag such as --preview-size is never saved as a preference.
  /** @type {Record<string, unknown>} */
  let saved = currentPrefs();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let saveTimer = null;

  function changedPrefs() {
    return Object.fromEntries(
      Object.entries(currentPrefs()).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(saved[key])),
    );
  }

  /** @returns {Promise<void>} */
  function persist() {
    cancel(saveTimer);
    saveTimer = null;
    const changes = changedPrefs();
    if (Object.keys(changes).length === 0) return Promise.resolve();
    saved = { ...saved, ...changes };
    return Promise.resolve()
      .then(() => modules.settings.saveSettings(context, changes))
      .catch((err) => notice(messageOf(err)));
  }


  /** @type {{ since: number } | null} */
  let scan = null;
  let scanQueued = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let refreshTimer = null;

  /** @param {Snapshot} snapshot */
  function show(snapshot) {
    try {
      model.setSnapshot(state, snapshot);
      adoptCwdRow();
    } catch (err) {
      notice(`Refresh failed: ${messageOf(err)}`);
    }
    requestRender();
  }

  let previousWarnings = new Set();
  async function refresh() {
    if (closed) return;
    if (scan && Date.now() - scan.since < t.refreshTimeout) {
      scanQueued = true;
      return;
    }
    cancel(refreshTimer);
    const run = (scan = { since: Date.now() });
    // A scan that never answers must not end refreshing for good.
    refreshTimer = later(t.refreshTimeout, refresh);
    try {
      const snapshot = await call(() =>
        modules.data.refresh(
          quiet,
          mux,
          (/** @type {Snapshot} */ partial) => {
            if (!closed && scan === run) show(carryOver(partial, state.snapshot));
          },
          state.baseByProject,
        ),
      );
      if (closed || scan !== run) return;
      show(snapshot);
      const warnings = snapshot.warnings ?? [];
      if (warnings.some(warning => !previousWarnings.has(warning))) {
        say(warnings.length === 1 ? "W details · " + warnings[0] : warnings.length + " scan warnings · W details");
      }
      previousWarnings = new Set(warnings);
    } catch (err) {
      if (!closed && scan === run) notice(`Refresh failed: ${messageOf(err)}`);
    }
    if (closed || scan !== run) return;
    scan = null;
    state.loading = false;
    requestRender();
    cancel(refreshTimer);
    if (scanQueued) {
      scanQueued = false;
      refresh();
    } else {
      refreshTimer = later(t.refresh, refresh);
    }
  }


  /** @type {Map<string, string>} What each row last showed, so moving back to it is not a blank pane. */
  const previews = new Map();
  /** @type {{ key: string, flight: { key: string, since: number } | null, timer: ReturnType<typeof setTimeout> | null }} */
  const preview = { key: "", flight: null, timer: null };

  /** @param {number} ms */
  function schedulePreview(ms) {
    cancel(preview.timer);
    preview.timer = later(ms, pollPreview);
  }

  /** One read at a time: a slow host gets the next read when it answers, not a pile of them. */
  async function pollPreview() {
    const row = currentRow();
    if (!row || state.diff) return schedulePreview(t.preview);
    if (preview.flight) {
      const age = Date.now() - preview.flight.since;
      if (age < t.previewTimeout) return schedulePreview(t.previewTimeout - age);
    }
    const flight = (preview.flight = { key: preview.key, since: Date.now() });
    const agents = state.tab === "agents";
    let text;
    try {
      text = await call(() => (agents ? modules.actions.capture(quiet, row) : modules.metadata.gitLog(quiet, row, mux)));
    } catch (err) {
      text = `(preview unavailable: ${plain(messageOf(err))})`;
    }
    if (closed || preview.flight !== flight) return;
    preview.flight = null;
    if (flight.key !== preview.key) return schedulePreview(0);
    previews.delete(flight.key);
    previews.set(flight.key, text);
    if (previews.size > MAX_REMEMBERED) previews.delete(previews.keys().next().value);
    if (state.preview !== text) {
      state.preview = text;
      requestRender();
    }
    if (!agents) return schedulePreview(t.logPreview);
    if (state.mode === "input") return schedulePreview(t.inputPreview);
    schedulePreview(row.host === "local" ? t.preview : t.remotePreview);
  }


  /**
   * @param {string} action
   * @param {Row} row
   * @param {Record<string, unknown>} [options]
   * @returns {Promise<string | void>}
   */
  const act = (action, row, options = {}) => call(() => modules.actions.act(quiet, mux, action, row, options));

  const services = {
    context: quiet,
    mux,
    commands: () => model.commands(state),
    act,
    progress: say,
  };

  /** @param {Row} row */
  const baseFor = (row) =>
    (state.baseByProject && Object.hasOwn(state.baseByProject, row.project) ? state.baseByProject[row.project] : row.base) ??
    null;

  /** @param {Row} row */
  async function jump(row) {
    const note = await act("jump", row);
    if (state.tab === "agents") model.recordJump(state, row.id);
    if (config.close_on_jump) return finish(0);
    if (note) say(note);
  }

  function jumpToLast() {
    const { agents = [], worktrees = [] } = state.snapshot ?? {};
    const row = [...agents, ...worktrees].find((candidate) => candidate.id === state.lastId);
    if (!row) return say(state.lastId ? "The last agent is no longer available" : "No earlier agent to return to");
    return jump(row);
  }

  /** @param {Row} row @param {string} text @param {string} what */
  async function send(row, text, what) {
    const note = await act("send", row, { text });
    say(note || `Sent ${what} to ${labelOf(row)}`);
  }

  /**
   * Not awaited by the event queue: a slow host must not hold up Esc. A result that arrives after
   * the list closed lands on an object nothing shows.
   * @param {Row} row
   */
  function showPrompts(row) {
    const overlay = openPrompts(state, row);
    call(() => prompts.loadPromptHistory(quiet, row))
      .then(
        (history) => {
          overlay.history = history;
        },
        (err) => {
          overlay.error = `History unavailable: ${plain(messageOf(err))}`;
        },
      )
      .then(requestRender);
  }

  /** @param {import("./prompt-overlay.mjs").PromptOverlay} overlay */
  async function jumpToSelectedPrompt(overlay) {
    const entry = selectedPrompt(overlay);
    if (!entry) return;
    overlay.error = "";
    try {
      await call(() => prompts.jumpToPrompt(quiet, overlay.row, overlay.history, entry));
    } catch (err) {
      overlay.error = `Jump failed: ${plain(messageOf(err))}`;
      return;
    }
    state.prompts = null;
    model.recordJump(state, overlay.row.id);
    if (config.close_on_jump) return finish(0);
  }

  /** @type {{ row: Row, base: string | null } | null} The row a diff was opened for, whatever is selected now. */
  let diffTarget = null;

  /** @param {Row} row @param {"wip" | "review"} mode */
  async function openDiff(row, mode) {
    const target = (diffTarget = { row, base: baseFor(row) });
    state.diff = { mode, row, lines: [], files: [], scroll: 0, added: 0, deleted: 0, loading: true };
    requestRender();
    try {
      state.diff = await call(() => modules.diff.loadDiff(quiet, row, mux, mode, target.base));
      state.diff.row = row;
    } catch (err) {
      cwdRoot = null;
      state.diff = null;
      diffTarget = null;
      throw err;
    }
  }

  /** @type {string | null} Worktree of the directory `--diff` was started in. */
  let cwdRoot = null;
  const STAND_IN = "cwd\0";

  /** `--diff`: the uncommitted changes of the worktree around the working directory, with or without an agent. */
  async function openCwdDiff() {
    /** @param {string[]} argv */
    const git = async (argv) => {
      const res = await call(() => context.local.exec(["git", ...argv], { cwd: context.cwd }));
      return res.code === 0 ? res.stdout.trim() : null;
    };
    const [root, branch] = await Promise.all([
      git(["rev-parse", "--show-toplevel"]),
      git(["symbolic-ref", "--short", "-q", "HEAD"]),
    ]);
    if (!root) return say("--diff needs a git worktree, and this directory is not in one");
    const project = await call(() => projectOf(context.local, root)).catch(() => basename(root));
    cwdRoot = localPathKey(root);
    /** @type {Row} */
    const row = {
      id: STAND_IN, host: "local", project, handle: null, path: root, branch: branch || null,
      merged: null, clean: null, age_secs: null, window: null, status: "-", record: "untracked",
      stale: false, main: false, kept: false, lane: null, mux: null, session: null, cwd: root,
      title: "", elapsed: null, kind: null, current: true, order: 0, base: null, git: null, pr: null,
    };
    await openDiff(row, "wip");
    adoptCwdRow();
  }

  /** Swap the stand-in row of `--diff` for the scanned one, which knows the agent that commit and merge go to. */
  function adoptCwdRow() {
    if (!cwdRoot || !diffTarget || !state.snapshot) return;
    /** @param {Row} row */
    const here = (row) => row.host === "local" && localPathKey(row.path) === cwdRoot;
    const row = state.snapshot.agents.find(here) ?? state.snapshot.worktrees.find(here);
    if (!row) return;
    diffTarget = { row, base: baseFor(row) };
    const index = state.rows.findIndex(here);
    if (row.session) cwdRoot = null;
    if (index >= 0) {
      state.index = index;
      if (state.selected) state.selected[state.tab] = state.rows[index].id;
    }
  }

  /** @param {string} kind */
  async function openDialog(kind) {
    const view = kind === "help" ? { ...services, commands: () => model.helpCommands(state) } : services;
    return perform(await call(() => modules.dialogs.openDialog(state, kind, view)), currentRow());
  }

  /** @type {Record<string, (effect: Effect, row: Row) => unknown>} */
  const EFFECTS = {
    quit: () => finish(0),
    jump: (_, row) => jump(row),
    last: jumpToLast,
    peek: async (_, row) => {
      const note = await act("peek", row);
      if (note) say(note);
    },
    input: async (effect, row) => {
      if (!holdInputTarget()) return;
      await act("input", row, { event: effect.event });
      schedulePreview(0);
    },
    commit: (_, row) => send(row, config.commit, "the commit prompt"),
    merge: (_, row) => send(row, config.merge, "the merge prompt"),
    send: (effect, row) => send(row, effect.text ?? "", "your comment"),
    diff: (_, row) => openDiff(row, "wip"),
    prompts: (_, row) => showPrompts(row),
    closeDiff: () => {
      cwdRoot = null;
      state.diff = null;
      diffTarget = null;
    },
    key: (effect) => route(keyEvent(effect.key ?? "")),
    refresh: () => {
      refresh();
    },
    updateRows: () => model.updateRows(state),
  };
  for (const action of ["openPr", "checks", "guide"]) {
    EFFECTS[action] = async (_, row) => {
      const note = await act(action, row);
      if (note) say(note);
    };
  }
  for (const kind of DIALOG_KINDS) EFFECTS[kind] = () => openDialog(kind);

  /**
   * @param {Effect | null | undefined} effect
   * @param {Row | undefined} row The row the effect is for
   */
  async function perform(effect, row) {
    if (!effect || !Object.hasOwn(EFFECTS, effect.type)) return;
    if (NEEDS_ROW.has(effect.type) && !row) return say("Nothing is selected");
    try {
      await EFFECTS[effect.type](effect, /** @type {Row} */ (row));
    } catch (err) {
      if (!closed) say(`${effect.type}: ${messageOf(err)}`);
    }
  }


  /**
   * The key a mouse event stands for in the open dialog, or nothing.
   * @param {Extract<InputEvent, { type: "mouse" }>} event
   */
  function dialogMouse(event) {
    const { dialog } = state;
    if (event.button === "up") return keyEvent("Up");
    if (event.button === "down") return keyEvent("Down");
    const hit = model.hitAt(frame.hits, event);
    if (!hit) return dialog.kind === "menu" ? keyEvent("Esc") : null;
    if (event.button !== "left") return null;
    if (hit.action === "key") return keyEvent(hit.value);
    if (hit.action !== "item") return null;
    dialog.index = hit.value;
    const key = Object.hasOwn(ITEM_CLICK_KEYS, dialog.kind) ? ITEM_CLICK_KEYS[dialog.kind] : null;
    return key ? keyEvent(key) : null;
  }

  /**
   * Scroll and file jumps happen here. Anything else in the diff view is a key for `diffEvent`.
   * @param {Extract<InputEvent, { type: "mouse" }>} event
   */
  function diffMouse(event) {
    const { diff } = state;
    const last = Math.max(0, diff.lines.length - frame.pageSize);
    /** @param {number} line */
    const scrollTo = (line) => {
      diff.scroll = Math.min(last, Math.max(0, line));
    };
    if (event.button === "up") return void scrollTo(diff.scroll - WHEEL_LINES);
    if (event.button === "down") return void scrollTo(diff.scroll + WHEEL_LINES);
    const hit = model.hitAt(frame.hits, event);
    if (event.button !== "left" || !hit) return null;
    if (hit.action === "key") return keyEvent(hit.value);
    // In patch mode the lines are one hunk, so a file's line in the whole diff has no place to scroll to.
    if (hit.action === "file" && diff.mode !== "patch") scrollTo(hit.value);
    return null;
  }

  /** @param {InputEvent} event */
  async function route(event) {
    if (state.prompts) {
      if (promptEvent(state, event, frame.hits) === "jump") await jumpToSelectedPrompt(state.prompts);
      return;
    }
    if (state.dialog) {
      const key = event.type === "mouse" ? dialogMouse(event) : event;
      if (!key) return;
      return perform(await call(() => modules.dialogs.dialogEvent(state, key, services)), currentRow());
    }
    if (state.diff && diffTarget) {
      const key = event.type === "mouse" ? diffMouse(event) : event;
      if (!key) return;
      const { row, base } = diffTarget;
      const effect = await call(() => modules.diff.diffEvent(quiet, row, mux, state.diff, key, frame.pageSize, base));
      return perform(effect, diffTarget?.row ?? row);
    }
    // The row is read after the model ran: a number key or a double click selects it and jumps in one event.
    const effect = model.handleEvent(state, event, frame.hits);
    return perform(effect, effect?.row ?? currentRow());
  }


  /** @type {Array<InputEvent | (() => Promise<unknown>)>} */
  const queue = [];
  let draining = false;
  /** @type {{ since: number } | null} */
  let busy = null;

  const forwarding = () => state.mode === "input" && !state.dialog && !state.diff;

  /**
   * One event at a time, each to the end of its effect, so a key typed after `d` reaches the
   * diff it opens and keys forwarded to an agent keep their order.
   */
  async function drain() {
    if (draining) return;
    draining = true;
    while (queue.length > 0 && !closed) {
      const next = /** @type {InputEvent | (() => Promise<unknown>)} */ (queue.shift());
      const toAgent = forwarding();
      const started = (busy = { since: Date.now() });
      const busyTimer = later(t.busyNotice, () => say(BUSY));
      try {
        await (typeof next === "function" ? next() : route(next));
      } catch (err) {
        if (!closed) say(messageOf(err));
      }
      cancel(busyTimer);
      busy = null;
      holdInputTarget();
      if (state.message === BUSY) state.message = "";
      // Keys typed while the screen stood still were typed blind. Running them now would surprise.
      if (!toAgent && Date.now() - started.since > t.blindInput) queue.length = 0;
      requestRender();
    }
    draining = false;
  }

  /** @param {InputEvent} event */
  function receive(event) {
    if (closed || !accepting) return;
    if (event.type === "key" && event.key === "Ctrl+c") {
      // In input mode Ctrl+c belongs to the agent, unless the dashboard itself is stuck.
      const stuck = busy !== null && Date.now() - busy.since > t.stuck;
      if (!forwarding() || stuck) return finish(0);
    }
    if (queue.length >= MAX_QUEUE) return;
    queue.push(event);
    drain();
  }


  const decoder = modules.input.createDecoder(receive);
  const wasRaw = Boolean(input.isRaw);

  /** @param {Buffer | string} chunk */
  function onData(chunk) {
    if (accepting) return decoder.write(chunk);
    // Keys typed before the first frame are dropped, except the one that means stop.
    if (chunk.includes(typeof chunk === "string" ? "\x03" : 3)) finish(0);
  }
  const onResize = () => {
    screen.invalidate();
    requestRender();
  };
  const onInputEnd = () => finish(0);
  const onStreamError = () => finish(1);
  const onResume = () => {
    if (closed) return;
    input.setRawMode(true);
    screen.enter();
    requestRender();
  };
  /** @type {Array<[string, () => void]>} */
  const processHooks = [
    ...Object.entries(SIGNAL_CODES).map(
      /** @returns {[string, () => void]} */
      ([signal, code]) => [
        signal,
        () => {
          // Leave the screen, save, then die of the signal as if it had never been caught.
          finish(code).then(() => terminal.kill(signal));
        },
      ],
    ),
    ["SIGCONT", onResume],
    ["exit", restore],
    ["uncaughtExceptionMonitor", restore],
  ];
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let ticker;

  /** Put the terminal back. Runs once, never throws, and does nothing that waits. */
  function restore() {
    if (restored) return;
    restored = true;
    closed = true;
    clearInterval(ticker);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    input.off("data", onData);
    input.off("end", onInputEnd);
    input.off("error", onStreamError);
    output.off("resize", onResize);
    output.off("error", onStreamError);
    for (const [name, hook] of processHooks) {
      try {
        terminal.signals.off(name, hook);
      } catch {}
    }
    try {
      decoder.end();
    } catch {}
    try {
      screen.leave();
    } catch {}
    try {
      input.setRawMode(wasRaw);
    } catch {}
    // A paused keyboard does not hold the process open.
    input.pause();
  }

  /** @type {Promise<void> | null} */
  let finishing = null;
  /**
   * @param {number} code
   * @param {unknown} [error] Reported to the caller once the terminal is back
   * @returns {Promise<void>} settles when the preferences are saved
   */
  function finish(code, error) {
    if (finishing) return finishing;
    restore();
    finishing = persist().then(() => {
      if (inFlight > 0) {
        // Abandoned reads would hold the process open until each one timed out.
        setTimeout(() => terminal.exit(), t.exitGrace).unref?.();
      }
      if (error === undefined) resolve(code);
      else reject(error);
    });
    return finishing;
  }

  try {
    input.setRawMode(true);
    input.on("data", onData);
    input.on("end", onInputEnd);
    input.on("error", onStreamError);
    output.on("resize", onResize);
    output.on("error", onStreamError);
    for (const [name, hook] of processHooks) {
      try {
        terminal.signals.on(name, hook);
      } catch {
        // Not every platform has every signal.
      }
    }
    input.resume();
    screen.enter();
  } catch (err) {
    restore();
    throw err;
  }

  if (!state.agentShortcodes) {
    modules.loadRexArt?.(context.env, state.theme?.endsWith("light")).then(icons => {
      if (closed || !icons.size) return;
      for (const [kind, png] of icons) screen.icons.set(kind, png);
      requestRender();
    });
  }
  ticker = setInterval(requestRender, t.tick);
  function acceptInput() {
    accepting = true;
    if (opts.diff) {
      queue.push(openCwdDiff);
      drain();
    }
  }
  if (t.typeahead > 0) later(t.typeahead, acceptInput);
  else acceptInput();
  requestRender();
  refresh();
  return done;
}
