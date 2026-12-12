import { listPrs } from "../github.mjs";
import {
  bounded,
  clamp,
  deny,
  editQuery,
  fuzzyMatch,
  ioFor,
  listBranches,
  perform,
  plain,
  selected,
} from "./dialogs-common.mjs";

/**
 * @typedef {import("./dialogs-common.mjs").Dialog} Dialog
 * @typedef {import("./dialogs-common.mjs").Kind} Kind
 * @typedef {import("./dialogs-common.mjs").Row} Row
 * @typedef {import("./dialogs-common.mjs").Services} Services
 */

/**
 * One line of the picker. A row with `blocked` cannot be chosen; any other row carries the
 * `add` options it stands for.
 * @typedef {object} Choice
 * @property {string} text
 * @property {string} [hint]
 * @property {string} [blocked]
 * @property {{ branch?: string, base?: string, pr?: number }} [options]
 * @property {{ doing: string, done: string, failed: string }} [words]
 */

const GH_TIMEOUT_MS = 20_000;
const FAILED = "Failed to create worktree";

const FOOTERS = {
  branch: "Enter select  ^b base  ^p PRs  Esc cancel",
  pr: "Enter checkout  ^p branches  Esc cancel",
  base: "Tab complete  Enter set base",
};

/** @param {Row} a @param {Row} b */
function sameClone(a, b) {
  return a.host === b.host && a.project === b.project
    && (!a.mainPath || !b.mainPath || a.mainPath === b.mainPath);
}

/**
 * Prefer the primary checkout of the selected clone when it is in the snapshot.
 * @param {any} state
 * @returns {Row | null}
 */
function anchorOf(state) {
  const worktrees = state.snapshot?.worktrees ?? [];
  const row = selected(state) ?? worktrees.find((w) => !state.project || w.project === state.project);
  if (!row) return null;
  return worktrees.find((w) => w.main && sameClone(w, row)) ?? row;
}

/** @param {string} text */
function prNumber(text) {
  const number = Number(/^#?(\d+)$/.exec(text)?.[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * @param {number} number
 * @param {string} text
 * @returns {Choice}
 */
function prChoice(number, text) {
  return {
    text,
    options: { pr: number },
    words: { doing: `Checking out PR #${number}...`, done: `Checked out PR #${number}`, failed: FAILED },
  };
}

/**
 * @param {Dialog} dialog
 * @param {string} name
 * @param {string} text
 * @returns {Choice}
 */
function branchChoice(dialog, name, text) {
  if (dialog.occupied.has(name)) return { text, blocked: `Branch '${name}' already has a worktree.` };
  const exists = dialog.branches.includes(name);
  return {
    text,
    hint: exists ? `Worktree for existing branch '${name}'` : `New branch from ${dialog.base}`,
    options: exists ? { branch: name } : { branch: name, base: dialog.base },
    words: { doing: `Creating worktree '${name}'...`, done: `Created worktree '${name}'`, failed: FAILED },
  };
}

/**
 * Branches matching the typed text, free ones first. Tab completion keeps the list still by
 * matching the text typed before the first Tab.
 * @param {Dialog} dialog
 * @returns {string[]}
 */
function matchingBranches(dialog) {
  const found = dialog.branches.filter((name) => fuzzyMatch(dialog.tabPrefix ?? dialog.query, name));
  return [...found.filter((name) => !dialog.occupied.has(name)), ...found.filter((name) => dialog.occupied.has(name))];
}

/**
 * @param {Dialog} dialog
 * @returns {Choice[]}
 */
function choicesOf(dialog) {
  if (dialog.mode === "pr") {
    if (!Array.isArray(dialog.prs)) return [];
    const query = dialog.query.trim();
    return dialog.prs
      .filter((pr) =>
        fuzzyMatch(query, pr.title) || fuzzyMatch(query, pr.branch) ||
        String(pr.number).includes(query) || fuzzyMatch(query, pr.author ?? ""))
      .map((pr) => prChoice(pr.number, `#${pr.number} ${plain(pr.title)}${pr.draft ? " [draft]" : ""}`));
  }
  const name = dialog.query.trim();
  const number = prNumber(name);
  const create = number
    ? [prChoice(number, `+ Checkout PR #${number}`)]
    : name ? [branchChoice(dialog, name, `+ Create "${name}"`)] : [];
  const branches = matchingBranches(dialog).map((branch) =>
    branchChoice(dialog, branch, dialog.occupied.has(branch) ? `${branch} (in use)` : branch));
  return [...create, ...branches];
}

/**
 * @param {Dialog} dialog
 * @returns {string[]}
 */
function prefaceOf(dialog) {
  if (dialog.mode === "pr") {
    if (dialog.prs === "loading") return ["Loading PRs..."];
    if (!Array.isArray(dialog.prs)) return [dialog.prs.error];
    if (dialog.choices.length === 0) return [dialog.query ? "No matching PRs." : "No open PRs."];
    return [];
  }
  const base = dialog.editingBase ? `Base: ${dialog.baseQuery}_` : `Base: ${dialog.base}`;
  if (dialog.choices.length === 0) return [base, "Type to search or create..."];
  const hint = dialog.choices[dialog.index].hint;
  return hint ? [base, hint] : [base];
}

/**
 * The next name after `current` among those matching `prefix`, wrapping around.
 * @param {string[]} names
 * @param {string} prefix
 * @param {string} current
 * @returns {{ name: string, at: number } | null}
 */
function cycle(names, prefix, current) {
  const found = names.filter((name) => fuzzyMatch(prefix, name));
  if (found.length === 0) return null;
  const at = (found.indexOf(current) + 1) % found.length;
  return { name: found[at], at };
}

/**
 * @param {Dialog} dialog
 * @param {import("./dialogs-common.mjs").DialogEvent} event
 */
function editBase(dialog, event) {
  if (event.key === "Tab") {
    dialog.baseTabPrefix ??= dialog.baseQuery;
    const next = cycle(dialog.branches, dialog.baseTabPrefix, dialog.baseQuery);
    if (next) dialog.baseQuery = next.name;
    return;
  }
  if (event.key === "Enter" || event.key === "Esc" || event.key === "Ctrl+b") {
    dialog.base = dialog.baseQuery.trim() || dialog.base;
    dialog.editingBase = false;
    return;
  }
  const text = editQuery(dialog.baseQuery, event);
  if (text === null) return;
  dialog.baseQuery = text;
  dialog.baseTabPrefix = null;
}

/**
 * Switch between branches and pull requests, loading the open pull requests on first use.
 * @param {any} state
 * @param {Dialog} dialog
 * @param {Services} services
 */
async function togglePrs(state, dialog, services) {
  dialog.index = 0;
  if (dialog.mode === "pr") {
    dialog.mode = "branch";
    return;
  }
  dialog.mode = "pr";
  if (dialog.prs === "loading" || Array.isArray(dialog.prs)) return;
  const request = ++dialog.request;
  dialog.prs = "loading";
  add.view(dialog);
  services.progress("Loading PRs...");
  let prs;
  try {
    const io = await ioFor(services, dialog.anchor);
    const all = await bounded(listPrs(io, { cwd: dialog.anchor.path }), GH_TIMEOUT_MS, "gh");
    prs = all.filter((pr) => pr.state === "open");
  } catch (err) {
    prs = { error: plain(err?.message ?? err) };
  }
  services.progress("");
  if (state.dialog === dialog && dialog.request === request) dialog.prs = prs;
}

/** @type {Kind} */
export const add = {
  click: "Enter",

  async open(state, services) {
    const anchor = anchorOf(state);
    if (!anchor) return deny(state, "No project context available.");
    const branches = await listBranches(services, anchor);
    if (!branches) return deny(state, "Failed to list branches.");
    const siblings = (state.snapshot?.worktrees ?? [])
      .filter((w) => sameClone(w, anchor));
    return {
      kind: "add",
      title: "",
      lines: [],
      items: [],
      index: 0,
      query: "",
      footer: "",
      anchor,
      branches,
      occupied: new Set(siblings.map((w) => w.branch).filter(Boolean)),
      tabPrefix: null,
      base: state.baseByProject?.[anchor.project]
        ?? (anchor.main ? anchor.branch : anchor.base ?? anchor.branch) ?? "main",
      editingBase: false,
      baseQuery: "",
      baseTabPrefix: null,
      mode: "branch",
      prs: null,
      request: 0,
    };
  },

  view(dialog) {
    dialog.choices = choicesOf(dialog);
    dialog.items = dialog.choices.map((choice) => choice.text);
    dialog.index = clamp(dialog.index, dialog.items.length);
    dialog.title = dialog.mode === "pr" ? "Checkout PR" : "Add Worktree";
    dialog.footer = FOOTERS[dialog.editingBase ? "base" : dialog.mode];
    dialog.lines = prefaceOf(dialog);
  },

  async on(state, dialog, event, services) {
    if (dialog.editingBase) {
      editBase(dialog, event);
      return null;
    }
    switch (event.key) {
      case "Esc":
        state.dialog = null;
        return null;
      case "Up":
        dialog.index = clamp(dialog.index - 1, dialog.items.length);
        return null;
      case "Down":
        if (dialog.index < dialog.choices.findLastIndex((choice) => !choice.blocked)) dialog.index += 1;
        return null;
      case "Tab": {
        if (dialog.mode === "pr") return null;
        dialog.tabPrefix ??= dialog.query;
        const free = dialog.branches.filter((name) => !dialog.occupied.has(name));
        const next = cycle(free, dialog.tabPrefix, dialog.query);
        if (next) {
          dialog.query = next.name;
          dialog.index = next.at + 1;
        }
        return null;
      }
      case "Ctrl+b":
        if (dialog.mode === "pr") return null;
        dialog.editingBase = true;
        dialog.baseQuery = dialog.base;
        dialog.baseTabPrefix = null;
        return null;
      case "Ctrl+p":
        await togglePrs(state, dialog, services);
        return null;
      case "Enter": {
        const choice = dialog.choices[dialog.index];
        if (!choice) return null;
        if (choice.blocked) return deny(state, choice.blocked);
        state.dialog = null;
        await perform(state, services, "add", dialog.anchor, choice.options, choice.words);
        return { type: "refresh" };
      }
    }
    const query = editQuery(dialog.query, event);
    if (query !== null) {
      dialog.query = query;
      dialog.tabPrefix = null;
      dialog.index = 0;
    }
    return null;
  },
};
