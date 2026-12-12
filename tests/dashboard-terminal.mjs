import { EventEmitter } from "node:events";
import { runDashboardWith } from "../scripts/lib/dashboard/runtime.mjs";
import * as actions from "../scripts/lib/dashboard/actions.mjs";
import * as data from "../scripts/lib/dashboard/data.mjs";
import * as dialogs from "../scripts/lib/dashboard/dialogs.mjs";
import * as diff from "../scripts/lib/dashboard/diff.mjs";
import * as input from "../scripts/lib/dashboard/input.mjs";
import * as metadata from "../scripts/lib/dashboard/metadata.mjs";
import * as model from "../scripts/lib/dashboard/model.mjs";
import * as render from "../scripts/lib/dashboard/render.mjs";
import * as settings from "../scripts/lib/dashboard/settings.mjs";

export async function until(check, what = "condition") {
  const deadline = performance.now() + 8000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 5));
  }
}

/** The keyboard: a raw-mode stream the test types into. */
export class Keyboard extends EventEmitter {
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
export class Display extends EventEmitter {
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

/** Run the real dashboard with terminal bytes and optional service substitutions. */
export function startTerminal(context, opts, overrides = {}, timing = {}, columns = 148, rows = 42) {
  const keyboard = new Keyboard();
  const display = Object.assign(new Display(), { columns, rows });
  const terminal = { input: keyboard, output: display, signals: new EventEmitter(), exit() {}, kill() {} };
  let state, code;
  let frame = { lines: [], hits: [] };
  const running = runDashboardWith(context, opts, {
    actions, data, dialogs, diff, input, metadata, settings,
    model: { ...model, createModel: (...args) => (state = model.createModel(...args)) },
    render: { render: (...args) => (frame = render.render(...args)) },
    ...overrides,
  }, terminal, { refresh: 60_000, tick: 20, typeahead: 0, selectDelay: 0, ...timing })
    .then(result => (code = result));
  return {
    keyboard, display, running,
    get state() { return state; },
    get frame() { return frame; },
    get code() { return code; },
    type: bytes => keyboard.emit("data", Buffer.from(bytes)),
    text: () => display.lines.join("\n"),
    async quit() {
      keyboard.emit("end");
      await running;
    },
  };
}

export async function dashboardTerminal(context, opts, check) {
  // Quitting can leave a background scan or preview using the disposable checkout.
  const reads = new Set();
  const track = fn => async (...args) => {
    const read = fn(...args);
    reads.add(read);
    try {
      return await read;
    } finally {
      reads.delete(read);
    }
  };
  const app = startTerminal(context, opts, {
    data: { refresh: track(data.refresh) },
    metadata: { gitLog: track(metadata.gitLog) },
  });
  const see = (text, present = true) => until(() => {
    if (app.code !== undefined) throw new Error("dashboard exited before the last key");
    return app.text().includes(text) === present;
  }, `"${text}" to ${present ? "appear" : "disappear"}`);
  try {
    await check({ see, type: app.type, text: app.text, rows: () => app.state.rows });
  } catch (error) {
    error.message += "\n" + app.text();
    throw error;
  } finally {
    await app.quit();
    await Promise.allSettled(reads);
  }
}
