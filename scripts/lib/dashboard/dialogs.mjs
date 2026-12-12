import { realpathSync } from "node:fs";

import { isClean, normalizeGitPath } from "../git.mjs";
import { SORT_CHOICES } from "./model.mjs";
import { tableColumns } from "./render-table.mjs";
import { add } from "./dialogs-add.mjs";
import {
  clamp,
  deny,
  editQuery,
  fuzzyScore,
  gitIn,
  listBranches,
  nameOf,
  perform,
  plain,
  selected,
  step,
  VIM,
} from "./dialogs-common.mjs";

/**
 * @typedef {import("./dialogs-common.mjs").Dialog} Dialog
 * @typedef {import("./dialogs-common.mjs").DialogEvent} DialogEvent
 * @typedef {import("./dialogs-common.mjs").Effect} Effect
 * @typedef {import("./dialogs-common.mjs").Kind} Kind
 * @typedef {import("./dialogs-common.mjs").Row} Row
 * @typedef {import("./dialogs-common.mjs").Services} Services
 */

/**
 * @param {any} state
 * @returns {null}
 */
function close(state) {
  state.dialog = null;
  return null;
}

/** @param {any} state */
function helpTitle(state) {
  if (state.diff) return state.diff.mode === "patch" ? "Patch Mode" : "Diff View";
  if (state.mode === "input") return "Input Mode";
  if (state.mode === "filter") return "Filter";
  return state.tab === "worktrees" ? "Worktrees" : "Dashboard";
}

/** @type {Kind} */
const help = {
  open(state, services) {
    const rows = services.commands().map(({ key, label }) => [plain(key), plain(label)]);
    const width = Math.max(8, ...rows.map(([key]) => key.length));
    return {
      kind: "help",
      title: helpTitle(state),
      lines: rows.map(([key, label]) => `${key.padStart(width)}  · ${label}`),
      items: [],
      index: 0,
      footer: "any key to close",
    };
  },
  view() {},
  on(state, _dialog, event) {
    return event.type === "key" ? close(state) : null;
  },
};

/** @type {Kind} */
const warnings = {
  open(state) {
    const messages = state.snapshot.warnings.map(plain);
    if (!messages.length) {
      state.message = "No scan warnings";
      return null;
    }
    return { kind: "warnings", title: "", messages, page: 0, lines: [], items: [], index: 0, footer: "j next  k previous  Esc close" };
  },
  view(dialog) {
    dialog.title = "Scan warning " + (dialog.page + 1) + " of " + dialog.messages.length;
    dialog.lines = [dialog.messages[dialog.page]];
  },
  on(state, dialog, event) {
    if (event.type !== "key") return null;
    if (["Esc", "q", "W"].includes(event.key)) return close(state);
    if (["Down", "j"].includes(event.key)) dialog.page = clamp(dialog.page + 1, dialog.messages.length);
    if (["Up", "k"].includes(event.key)) dialog.page = clamp(dialog.page - 1, dialog.messages.length);
    return null;
  },
};

/** @type {Kind} */
const columns = {
  click: " ",
  open(state) {
    return {
      kind: "columns", title: state.tab === "worktrees" ? "Worktree columns" : "Agent columns",
      choices: tableColumns(state), index: 0, items: [], lines: [], reset: false,
      footer: "Space toggle  Enter save  Esc cancel",
    };
  },
  view(dialog) {
    dialog.items = dialog.choices.map(({ name, column, visible }) => {
      const label = name === "number" ? "Number" : name === "window" ? "Window" : column.header;
      return (visible ? "[x] " : "[ ] ") + label;
    });
    dialog.lines = [dialog.warning || "K move up  J move down  r reset"];
  },
  on(state, dialog, event) {
    if (event.type !== "key") return null;
    const { key } = event;
    const { choices, index } = dialog;
    dialog.warning = "";
    if (key === "Esc" || key === "q") return close(state);
    if (key === "Enter") {
      const names = choices.filter(choice => choice.visible).map(choice => choice.name);
      const pref = state.tab === "worktrees" ? "worktreeColumns" : "agentColumns";
      state[pref] = dialog.reset ? null : names;
      return close(state);
    }
    if (key === "r") {
      dialog.choices = tableColumns(state, true);
      dialog.index = 0;
      dialog.reset = true;
    } else if (key === " ") {
      if (choices[index].visible && choices.filter(c => c.visible).length === 1) {
        dialog.warning = "Keep at least one column visible";
        return null;
      }
      choices[index].visible = !choices[index].visible;
      dialog.reset = false;
    } else if (key === "J" || key === "K" || key === "Left" || key === "Right") {
      const to = clamp(index + (key === "J" || key === "Right" ? 1 : -1), choices.length);
      [choices[index], choices[to]] = [choices[to], choices[index]];
      dialog.index = to;
      dialog.reset = false;
    } else {
      step(dialog, event, VIM);
    }
    return null;
  },
};

const KEY_NAMES = new Map([["Bksp", "Backspace"], ["Space", " "], ["Return", "Enter"], ["Escape", "Esc"]]);
const EVENT_KEY =
  /^(?:.|Enter|Tab|Backspace|Esc|Up|Down|Left|Right|Home|End|PageUp|PageDown|Delete|(?:Ctrl|Alt|Shift)\+(?:.|[A-Z][A-Za-z]+))$/u;

/**
 * Commands a single key event can run. Help rows such as `j/k` or `1-9` describe several keys
 * and are left out.
 * @param {Services} services
 * @returns {Array<{ key: string, hint: string, label: string }>}
 */
function runnable(services) {
  return services.commands()
    .map(({ key, label }) => ({ key: KEY_NAMES.get(key) ?? key, hint: plain(key), label: plain(label) }))
    .filter(({ key }) => EVENT_KEY.test(key));
}

/**
 * @param {Array<{ hint: string, label: string }>} commands
 * @returns {string[]}
 */
function commandLines(commands) {
  const labelWidth = Math.max(0, ...commands.map(({ label }) => label.length));
  const hintWidth = Math.max(0, ...commands.map(({ hint }) => hint.length));
  return commands.map(({ hint, label }) => `${label.padEnd(labelWidth)}  ${hint.padStart(hintWidth)}`);
}

/**
 * A dialog that filters a list as the user types and acts on the chosen entry.
 * @template T
 * @param {object} spec
 * @param {string} spec.kind
 * @param {string} spec.title
 * @param {string} spec.footer
 * @param {string} spec.empty
 * @param {(state: any, services: Services) => object | null | Promise<object | null>} spec.open
 *   returns `choices`, and optionally `index`, `preface` and fields for `choose`
 * @param {(choices: T[], query: string) => T[]} spec.filter
 * @param {(shown: T[], dialog: Dialog) => string[]} spec.labels
 * @param {(state: any, dialog: Dialog, choice: T) => Effect | null} spec.choose
 * @returns {Kind}
 */
function picker(spec) {
  return {
    click: "Enter",
    async open(state, services) {
      const fields = await spec.open(state, services);
      if (!fields) return null;
      return { kind: spec.kind, title: spec.title, lines: [], items: [], index: 0, query: "", footer: spec.footer, ...fields };
    },
    view(dialog) {
      dialog.shown = spec.filter(dialog.choices, dialog.query);
      dialog.items = spec.labels(dialog.shown, dialog);
      dialog.index = clamp(dialog.index, dialog.items.length);
      dialog.lines = [...(dialog.preface ?? []), ...(dialog.shown.length ? [] : [spec.empty])];
    },
    on(state, dialog, event) {
      if (event.key === "Esc") return close(state);
      if (event.key === "Enter") {
        if (dialog.index >= dialog.shown.length) return null;
        state.dialog = null;
        return spec.choose(state, dialog, dialog.shown[dialog.index]);
      }
      if (step(dialog, event)) return null;
      const query = editQuery(dialog.query, event);
      if (query !== null) {
        dialog.query = query;
        dialog.index = 0;
      }
      return null;
    },
  };
}

/**
 * @param {string[]} names
 * @param {string} query
 */
function containing(names, query) {
  const text = query.toLowerCase();
  return names.filter((name) => name.toLowerCase().includes(text));
}

const palette = picker({
  kind: "palette",
  title: "Command Palette",
  footer: "Enter run  Esc cancel",
  empty: "No matching commands.",
  open: (_state, services) => ({ choices: runnable(services) }),
  filter(commands, query) {
    const text = query.toLowerCase();
    if (!text) return commands;
    return commands
      .map((command) => ({ command, score: fuzzyScore(text, command.label.toLowerCase()) }))
      .filter(({ score }) => score !== null)
      .sort((a, b) => b.score - a.score)
      .map(({ command }) => command);
  },
  labels: commandLines,
  choose: (_state, _dialog, command) => ({ type: "key", key: command.key }),
});

const ALL_PROJECTS = "All projects";

const project = picker({
  kind: "project",
  title: "Switch Project",
  footer: "Enter switch  Esc cancel",
  empty: "No matching projects.",
  open(state) {
    const rows = [...(state.snapshot?.worktrees ?? []), ...(state.snapshot?.agents ?? [])];
    const names = [...new Set(rows.map((row) => row.project).filter((name) => name && plain(name) === name))];
    if (names.length === 0) return deny(state, "No projects found.");
    const choices = [ALL_PROJECTS, ...names.sort((a, b) => a.localeCompare(b))];
    const current = state.project ?? ALL_PROJECTS;
    return { choices, current, index: Math.max(0, choices.indexOf(current)) };
  },
  filter: containing,
  labels: (shown, dialog) => shown.map((name) => (name === dialog.current ? `${name} (current)` : name)),
  choose(state, _dialog, name) {
    state.project = name === ALL_PROJECTS ? null : name;
    return { type: "updateRows" };
  },
});

const base = picker({
  kind: "base",
  title: "Set Base Branch",
  footer: "Enter set base  Esc cancel",
  empty: "No matching branches.",
  async open(state, services) {
    const row = selected(state);
    if (!row) return null;
    const branches = await listBranches(services, row);
    if (!branches) return deny(state, "Failed to list branches.");
    const current = state.baseByProject?.[row.project] ?? row.base ?? null;
    const choices = branches.includes(current) ? [current, ...branches.filter((name) => name !== current)] : branches;
    return { choices, current, project: row.project, preface: [`Base for ${plain(row.project)}`] };
  },
  filter: containing,
  labels: (shown, dialog) => shown.map((name) => (name === dialog.current ? `${name} (current)` : name)),
  choose(state, dialog, branch) {
    state.baseByProject = { ...state.baseByProject, [dialog.project]: branch };
    state.message = `Base for '${plain(dialog.project)}' set to '${branch}'`;
    return { type: "refresh" };
  },
});

const AGENT_MENU = { title: "Agent actions", keys: ["Enter", "p", "d", "i", "o", "O", "b", "r", "X"] };
const WORKTREE_MENU = { title: "Worktree actions", keys: ["Enter", "o", "O", "b", "c", "r"] };

/** @type {Kind} */
const menu = {
  click: "Enter",
  open(state, services) {
    const row = selected(state);
    const { title, keys } = state.tab === "worktrees" ? WORKTREE_MENU : AGENT_MENU;
    const commands = runnable(services);
    const entries = keys.map((key) => commands.find((command) => command.key === key)).filter(Boolean);
    if (!row || entries.length === 0) return null;
    return { kind: "menu", title, lines: [], items: commandLines(entries), index: 0, footer: "", entries, target: row.id };
  },
  view() {},
  on(state, dialog, event) {
    if (event.type !== "key") return null;
    if (event.key === "Esc" || event.key === "q") return close(state);
    if (step(dialog, event, VIM)) return null;
    const entry = event.key === "Enter"
      ? dialog.entries[dialog.index]
      : dialog.entries.find(({ key }) => key === event.key);
    if (!entry) return null;
    state.dialog = null;
    if (selected(state)?.id !== dialog.target) return deny(state, "The selection changed. Nothing was run.");
    return { type: "key", key: entry.key };
  },
};

/** @type {Kind} */
const sort = {
  click: "Enter",
  open(state) {
    const worktrees = state.tab === "worktrees";
    const choices = SORT_CHOICES[worktrees ? "worktrees" : "agents"];
    const pref = worktrees ? "worktreeSort" : "sort";
    const items = commandLines(choices.map(({ key, mode, label }) => ({
      hint: key,
      label: mode === state[pref] ? `${label} (current)` : label,
    })));
    const index = choices.findIndex(({ mode }) => mode === state[pref]);
    return {
      kind: "sort", title: worktrees ? "Sort worktrees" : "Sort agents", lines: [], items,
      index: Math.max(0, index), footer: "Enter sort  Esc cancel", choices, pref,
    };
  },
  view() {},
  on(state, dialog, event) {
    if (event.type !== "key") return null;
    if (event.key === "Esc" || event.key === "q") return close(state);
    if (step(dialog, event, VIM)) return null;
    const choice = event.key === "Enter"
      ? dialog.choices[dialog.index]
      : dialog.choices.find(({ key }) => key === event.key);
    if (!choice) return null;
    state.dialog = null;
    state[dialog.pref] = choice.mode;
    state.message = `Sort: ${choice.mode}`;
    return { type: "updateRows" };
  },
};

/**
 * A yes-or-no question about one row. Only `y` confirms; a paste never does.
 * @param {object} spec
 * @param {string} spec.kind the dialog kind, which is also the action to run
 * @param {string} spec.title
 * @param {string} spec.verb
 * @param {(row: Row, name: string) => string | null} [spec.refuse]
 * @param {(row: Row, name: string) => string[]} spec.ask
 * @param {(name: string) => { doing: string, done: string, failed: string }} spec.words
 * @returns {Kind}
 */
function confirmation(spec) {
  return {
    open(state) {
      const row = selected(state);
      if (!row) return null;
      const name = nameOf(row);
      const refusal = spec.refuse?.(row, name);
      if (refusal) return deny(state, refusal);
      return {
        kind: spec.kind,
        title: spec.title,
        lines: spec.ask(row, name),
        items: [],
        index: 0,
        footer: `y ${spec.verb}  n cancel`,
        target: row,
        name,
      };
    },
    view() {},
    async on(state, dialog, event, services) {
      if (event.type !== "key") return null;
      state.dialog = null;
      if (event.key !== "y") return null;
      await perform(state, services, spec.kind, dialog.target, {}, spec.words(dialog.name));
      return { type: "refresh" };
    },
  };
}

const kill = confirmation({
  kind: "kill",
  title: "Kill Agent",
  verb: "kill",
  ask: (row, name) => [`Kill ${row.status === "working" ? "working " : ""}agent '${name}'?`],
  words: (name) => ({
    doing: `Killing agent '${name}'...`,
    done: `Killed agent '${name}'`,
    failed: `Failed to kill agent '${name}'`,
  }),
});

const closeWindow = confirmation({
  kind: "close",
  title: "Close Window",
  verb: "close",
  refuse(row, name) {
    if (row.main) return "Use the multiplexer to close a window on the main worktree.";
    return row.window === false ? `No window is open for '${name}'.` : null;
  },
  ask: (_row, name) => [`Close the window for '${name}'?`, "The worktree and its branch stay."],
  words: (name) => ({
    doing: `Closing window for '${name}'...`,
    done: `Closed window for '${name}'`,
    failed: `Failed to close window for '${name}'`,
  }),
});

/** @param {Row} row */
function untrackedRemote(row) {
  return row.host !== "local" && row.record === "untracked";
}

const REMOVING = new WeakMap();

/**
 * @param {any} state
 * @returns {Set<string>}
 */
function removing(state) {
  if (!REMOVING.has(state)) REMOVING.set(state, new Set());
  return REMOVING.get(state);
}

/**
 * Remove one worktree, keeping a second removal of the same row out while it runs.
 * @param {any} state
 * @param {Services} services
 * @param {Row} row
 * @param {string} name
 * @param {{ keepBranch: boolean, force: boolean }} options
 */
async function removeRow(state, services, row, name, options) {
  removing(state).add(row.id);
  try {
    return await perform(state, services, "remove", row, options, {
      doing: `Removing '${name}'...`,
      done: `Removed '${name}'`,
      failed: `Failed to remove '${name}'`,
    });
  } finally {
    removing(state).delete(row.id);
  }
}

/**
 * The worktree row behind the cursor: on the agents tab, the worktree the agent runs in.
 * @param {any} state
 * @returns {Row | null}
 */
function worktreeUnderCursor(state) {
  const row = selected(state);
  if (!row || state.tab !== "agents") return row;
  return state.snapshot?.worktrees?.find((w) => w.host === row.host && w.path === row.path) ?? row;
}

/**
 * @param {Services} services
 * @param {Row} row
 * @returns {Promise<boolean | null>} null when git could not say
 */
async function isDirty(services, row) {
  try {
    const { staged, unstaged, untracked } = await gitIn(services, row, isClean);
    return staged.length + unstaged.length + untracked.length > 0;
  } catch {
    return row.clean === false ? true : null;
  }
}

/** @param {Dialog} dialog */
function needsForce(dialog) {
  return dialog.dirty !== false || dialog.target.kept;
}

/** @type {Kind} */
const remove = {
  async open(state, services) {
    const row = worktreeUnderCursor(state);
    if (!row) return null;
    const name = nameOf(row);
    if (row.main) return deny(state, "This is the primary checkout. Only linked worktrees can be removed.");
    if (untrackedRemote(row)) return deny(state, `Manage this untracked worktree on '${plain(row.host)}'.`);
    if (removing(state).has(row.id)) return deny(state, `Already removing '${name}'.`);
    const dirty = await isDirty(services, row);
    return {
      kind: "remove",
      title: "Remove Worktree",
      lines: [],
      items: [],
      index: 0,
      footer: "",
      target: row,
      name,
      dirty,
      keepBranch: row.merged === null && row.branch !== null,
      armed: false,
    };
  },
  view(dialog) {
    const row = dialog.target;
    const warnings = [
      dialog.dirty === true && "Has uncommitted changes.",
      dialog.dirty === null && "Could not check for uncommitted changes.",
      row.merged === "unmerged" && "Has unmerged commits.",
      row.merged === null && "Could not verify whether this branch was merged.",
      row.kept && "Marked keep.",
      row.status === "working" && "An agent is working here.",
    ].filter(Boolean);
    const branch = row.branch === null
      ? "Detached HEAD, no branch to delete."
      : dialog.keepBranch ? "Branch will be kept." : "Branch will be deleted.";
    const location = `${plain(row.host)} · ${plain(row.path)}`;
    dialog.lines = [`Remove ${dialog.name}?`, location, ...warnings, branch];
    const confirm = !needsForce(dialog) ? "y remove" : dialog.armed ? "y confirm force" : "f force";
    dialog.footer = `${confirm}  n cancel  k ${dialog.keepBranch ? "delete" : "keep"} branch`;
  },
  async on(state, dialog, event, services) {
    if (event.type !== "key") return null;
    switch (event.key) {
      case "k":
        dialog.keepBranch = !dialog.keepBranch;
        return null;
      case "f":
        dialog.armed ||= needsForce(dialog);
        return null;
      case "y":
        if (needsForce(dialog) && !dialog.armed) return null;
        state.dialog = null;
        await removeRow(state, services, dialog.target, dialog.name, {
          keepBranch: dialog.keepBranch,
          force: dialog.dirty !== false,
        });
        return { type: "refresh" };
      default:
        return close(state);
    }
  },
};

/**
 * Why a worktree can go, or null. A finished pull request marked `outdated` lacks commits of the
 * branch, so it proves nothing. Only a branch that tracks no upstream counts as merged locally;
 * rows that carry no upstream fact are taken to track none.
 * @param {Row} row
 */
function sweepReason(row) {
  const pr = row.pr?.outdated && row.pr.state !== "OPEN" ? null : row.pr;
  if (pr?.state === "MERGED") return "PR merged";
  if (pr?.state === "CLOSED") return "PR closed";
  if (row.git?.gone) return "upstream gone";
  if (pr || row.git?.upstream) return null;
  if (row.merged === "merged") return "merged locally";
  return row.merged === "squash-merged" ? "squash-merged" : null;
}

/**
 * @param {Row} row
 * @returns {boolean} whether the row holds the base or the remote default branch
 */
function onTrunk(row) {
  return row.branch !== null && (row.branch === row.base || row.git?.trunk === true);
}

/**
 * @param {Row} row
 * @returns {string | null} why the row cannot be ticked
 */
function sweepBlock(row) {
  if (row.clean === false || row.git?.added > 0 || row.git?.deleted > 0) return "dirty";
  return row.clean === true ? null : "state unknown";
}

/**
 * A test for whether the dashboard itself runs inside a row's worktree.
 * @param {Services} services
 * @returns {(row: Row) => boolean}
 */
function holdsCwd(services) {
  const { cwd, local } = services.context;
  const fold = (dir) => {
    let real = dir;
    try {
      real = realpathSync.native(dir);
    } catch {}
    const name = normalizeGitPath(real);
    return local.os === "windows" ? name.toLowerCase() : name;
  };
  const here = fold(cwd);
  return (row) => {
    if (row.host !== "local") return false;
    const root = fold(row.path);
    return here === root || here.startsWith(`${root}/`);
  };
}

/**
 * One worktree offered for removal. `blocked` says why it cannot be ticked.
 * @typedef {{ row: Row, name: string, reason: string, blocked: string | null, note: string | null, ticked: boolean }} Candidate
 */

/**
 * @param {any} state
 * @param {Services} services
 * @returns {Candidate[]}
 */
function sweepCandidates(state, services) {
  const current = holdsCwd(services);
  const rows = (state.snapshot?.worktrees ?? []).filter((row) =>
    (!state.project || row.project === state.project) &&
    !row.main && !onTrunk(row) && !row.kept && row.record !== "foreign" && !untrackedRemote(row) &&
    !removing(state).has(row.id) && !current(row) && sweepReason(row));
  const manyProjects = new Set(rows.map((row) => row.project)).size > 1;
  return rows.map((row) => {
    const reason = sweepReason(row);
    const blocked = sweepBlock(row);
    const unproven = reason === "upstream gone" && row.pr?.outdated;
    const keepBranch = reason === "PR closed" || reason === "upstream gone";
    const hold = row.status === "working" ? "agent working" : unproven ? "new commits" : keepBranch ? "keep branch" : null;
    const where = `${manyProjects ? `${plain(row.project)}/` : ""}${nameOf(row)}${row.host === "local" ? "" : ` @${plain(row.host)}`}`;
    return {
      row,
      name: where,
      reason,
      keepBranch,
      blocked,
      note: blocked ?? hold,
      ticked: !blocked && !hold && (reason !== "merged locally" || row.stale === true),
    };
  });
}

/**
 * @param {any} state
 * @param {Dialog} dialog
 * @param {Services} services
 * @returns {Promise<Effect | null>}
 */
async function runSweep(state, dialog, services) {
  const chosen = dialog.candidates.filter((candidate) => candidate.ticked);
  if (chosen.length === 0) return close(state);
  let failed = 0;
  for (const [index, { row, name, keepBranch }] of chosen.entries()) {
    dialog.busy = `${name} (${index + 1}/${chosen.length})`;
    sweep.view(dialog);
    if (!(await removeRow(state, services, row, name, { keepBranch, force: false }))) failed += 1;
  }
  if (state.dialog === dialog) state.dialog = null;
  state.message = failed
    ? `Sweep removed ${chosen.length - failed}, failed ${failed} of ${chosen.length} worktrees`
    : "Sweep complete";
  return { type: "refresh" };
}

/** @type {Kind} */
const sweep = {
  click: " ",
  open(state, services) {
    return {
      kind: "sweep",
      title: "Sweep",
      lines: [],
      items: [],
      index: 0,
      footer: "",
      candidates: sweepCandidates(state, services),
      busy: null,
    };
  },
  view(dialog) {
    if (dialog.busy) {
      Object.assign(dialog, { lines: ["Removing worktrees...", dialog.busy], items: [], footer: "" });
      return;
    }
    const ticked = dialog.candidates.filter((candidate) => candidate.ticked).length;
    dialog.items = dialog.candidates.map(({ name, reason, note, ticked: on }) =>
      `[${on ? "x" : " "}] ${name} (${note ? `${reason}, ${note}` : reason})`);
    dialog.index = clamp(dialog.index, dialog.items.length);
    dialog.lines = dialog.items.length ? [] : ["No merged or gone worktrees found."];
    dialog.footer = dialog.items.length
      ? `Space toggle  Enter remove${ticked ? ` (${ticked})` : ""}  Esc cancel`
      : "any key to close";
  },
  on(state, dialog, event, services) {
    if (event.type !== "key") return null;
    if (step(dialog, event, VIM)) return null;
    if (event.key === " ") {
      const candidate = dialog.candidates[dialog.index];
      if (candidate && !candidate.blocked) candidate.ticked = !candidate.ticked;
      return null;
    }
    return event.key === "Enter" ? runSweep(state, dialog, services) : close(state);
  },
};

/** @type {Map<string, Kind>} */
const KINDS = new Map(Object.entries({ help, warnings, columns, palette, menu, kill, close: closeWindow, remove, sweep, add, base, project, sort }));

/**
 * Open a dialog of `kind` for the row under the cursor and keep that row as its target.
 * Leaves `state.dialog` null and explains in `state.message` when the dialog cannot open.
 *
 * @param {any} state
 * @param {string} kind
 * @param {Services} services
 * @returns {Promise<Effect | null>}
 */
export async function openDialog(state, kind, services) {
  const spec = KINDS.get(kind);
  if (!spec) throw new Error(`unknown dialog kind "${kind}"`);
  const dialog = await spec.open(state, services);
  if (dialog) spec.view(dialog);
  state.dialog = dialog;
  return null;
}

/**
 * The key or paste an event stands for. A wheel turn moves the cursor and an item click picks
 * that item, in the kinds that take clicks.
 * @param {Dialog} dialog
 * @param {Kind} spec
 * @param {DialogEvent} event
 * @returns {DialogEvent | null}
 */
function inputOf(dialog, spec, event) {
  if (event.type === "key" || event.type === "paste") return event;
  if (!spec.click) return null;
  if (event.type === "item" && event.index >= 0 && event.index < dialog.items.length) {
    dialog.index = event.index;
    return { type: "key", key: spec.click };
  }
  if (event.type === "mouse" && (event.button === "up" || event.button === "down")) {
    return { type: "key", key: event.button === "up" ? "Up" : "Down" };
  }
  return null;
}

/**
 * Apply one event to the open dialog. Confirmed actions run on the target the dialog opened
 * with, through `services.act`.
 *
 * @param {any} state
 * @param {DialogEvent} event
 * @param {Services} services
 * @returns {Promise<Effect | null>} `key` to run a command, `refresh` after a change,
 *   `updateRows` after a project switch, `quit`, or null
 */
export async function dialogEvent(state, event, services) {
  const dialog = state.dialog;
  const spec = KINDS.get(dialog?.kind);
  if (!spec) return null;
  const interrupt = event.type === "key" && event.key === "Ctrl+c";
  if (dialog.busy) return interrupt ? { type: "quit" } : null;
  if (interrupt) return close(state);
  dialog.index = clamp(dialog.index, dialog.items.length);
  const input = inputOf(dialog, spec, event);
  if (!input) return null;
  const effect = (await spec.on(state, dialog, input, services)) ?? null;
  if (state.dialog === dialog) spec.view(dialog);
  return effect;
}
