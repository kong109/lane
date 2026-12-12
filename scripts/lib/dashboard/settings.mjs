import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadDashboardConfig } from "../config.mjs";

/**
 * @typedef {import("../types.mjs").Context} Context
 * @typedef {import("../types.mjs").DashboardConfig} DashboardConfig
 */

/**
 * What the dashboard remembers between runs, stored as `dashboard.json` in the state directory.
 *
 * @typedef {object} DashboardPrefs
 * @property {DashboardConfig["sort_mode"]} sort
 * @property {"natural" | "age"} worktreeSort
 * @property {"both" | "primary" | "linked"} worktreeView
 * @property {string[] | null} [agentColumns]
 * @property {string[] | null} [worktreeColumns]
 * @property {boolean} sessionOnly
 * @property {boolean} hideStale
 * @property {number} previewSize
 * @property {string} theme
 * @property {string | null} lastId Row to return to with the last-agent key
 * @property {string | null} jumpedId Row of the most recent jump, which becomes `lastId` on the next one
 * @property {Record<string, string>} baseByProject
 */

const SORTS = ["priority", "project", "recency", "natural"];
const WORKTREE_SORTS = ["natural", "age"];
const MAX_TEXT = 512;

/** @param {unknown} value */
function readColumns(value) {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const names = value.filter(name => typeof name === "string" && /^[a-z_]+$/.test(name));
  return names.length ? [...new Set(names)] : undefined;
}

/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;

/**
 * One reader per stored key. Each returns the value to keep, or `undefined` for one to discard,
 * so a file edited by hand or written by another version can never put a bad value in the model.
 *
 * @type {{ [K in keyof DashboardPrefs]: (value: unknown) => DashboardPrefs[K] | undefined }}
 */
const READERS = {
  sort: (value) => (SORTS.includes(/** @type {string} */ (value)) ? /** @type {DashboardPrefs["sort"]} */ (value) : undefined),
  worktreeSort: (value) =>
    WORKTREE_SORTS.includes(/** @type {string} */ (value)) ? /** @type {"natural" | "age"} */ (value) : undefined,
  worktreeView: value => value === "primary" || value === "linked" || value === "both" ? value : undefined,
  agentColumns: readColumns,
  worktreeColumns: readColumns,
  sessionOnly: (value) => (typeof value === "boolean" ? value : undefined),
  hideStale: (value) => (typeof value === "boolean" ? value : undefined),
  previewSize: (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 90 ? value : undefined,
  theme: (value) => (isText(value) ? /** @type {string} */ (value) : undefined),
  lastId: (value) => (value === null || isText(value) ? /** @type {string | null} */ (value) : undefined),
  jumpedId: (value) => (value === null || isText(value) ? /** @type {string | null} */ (value) : undefined),
  baseByProject: (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return Object.fromEntries(Object.entries(value).filter(([project, base]) => isText(project) && isText(base)));
  },
};

/**
 * @param {unknown} stored
 * @returns {Partial<DashboardPrefs>}
 */
function readPrefs(stored) {
  /** @type {Record<string, unknown>} */
  const kept = {};
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return kept;
  for (const [key, read] of Object.entries(READERS)) {
    if (!Object.hasOwn(stored, key)) continue;
    const value = read(/** @type {Record<string, unknown>} */ (stored)[key]);
    if (value !== undefined) kept[key] = value;
  }
  return kept;
}

/** @param {Context} context */
const prefsFile = (context) => join(context.dirs.state, "dashboard.json");

/**
 * A missing or damaged file reads as no preferences, so the dashboard still opens.
 *
 * @param {string} file
 * @returns {Promise<Partial<DashboardPrefs>>}
 */
async function readStored(file) {
  try {
    return readPrefs(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return {};
  }
}

/**
 * Load the dashboard config and the preferences saved by earlier runs.
 * A saved preference wins over the config key that only sets its starting value.
 *
 * @param {Context} context
 * @returns {Promise<{ config: Readonly<DashboardConfig>, prefs: DashboardPrefs }>}
 */
export async function loadSettings(context) {
  const [config, stored] = await Promise.all([
    loadDashboardConfig(context.local, { configDir: context.dirs.config, cwd: context.cwd }),
    readStored(prefsFile(context)),
  ]);
  return {
    config,
    prefs: {
      sort: config.sort_mode,
      worktreeSort: "natural",
      worktreeView: "both",
      sessionOnly: false,
      hideStale: false,
      previewSize: config.preview_size,
      theme: config.theme,
      lastId: null,
      jumpedId: null,
      baseByProject: {},
      ...stored,
    },
  };
}

/** @type {Map<string, Promise<void>>} */
const writes = new Map();

/**
 * Save the given preferences over the stored ones. Keys left out keep their stored value, so a
 * caller can save only what the user changed and a second dashboard does not lose its own changes.
 *
 * @param {Context} context
 * @param {Partial<DashboardPrefs>} prefs
 * @returns {Promise<void>}
 */
export function saveSettings(context, prefs) {
  const file = prefsFile(context);
  const changes = readPrefs(prefs);
  const write = (writes.get(file) ?? Promise.resolve()).then(async () => {
    const before = await readStored(file);
    const after = { ...before, ...changes };
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    const temp = join(dirname(file), `.dashboard-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temp, `${JSON.stringify(after, null, 2)}\n`);
      await rename(temp, file);
    } catch (err) {
      await unlink(temp).catch(() => {});
      throw new Error(`cannot save dashboard settings to ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const settled = write.catch(() => {});
  writes.set(file, settled);
  settled.then(() => {
    if (writes.get(file) === settled) writes.delete(file);
  });
  return write;
}
