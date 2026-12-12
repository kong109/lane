import { describe, expect, test } from "bun:test";
import { formatDashboard } from "../scripts/lib/dashboard-table.mjs";

/** @typedef {import("../scripts/lib/dashboard-table.mjs").DashboardRow} DashboardRow */

/**
 * @param {Partial<DashboardRow>} [overrides]
 * @returns {DashboardRow}
 */
function row(overrides = {}) {
  return {
    host: "local",
    project: "lane",
    handle: "feat-a",
    path: "/work/lane__worktrees/feat-a",
    branch: "feat-a",
    merged: "unmerged",
    clean: true,
    age_secs: 90,
    window: true,
    status: "working",
    record: "lane",
    stale: false,
    main: false,
    kept: false,
    ...overrides,
  };
}

/**
 * @param {string} table
 * @returns {string[][]}
 */
function cellsOf(table) {
  return table
    .trimEnd()
    .split("\n")
    .map((line) => line.split(/ {2,}/));
}

describe("formatDashboard", () => {
  test("reports that there are no worktrees", () => {
    expect(formatDashboard([])).toBe("No worktrees found.\n");
  });

  test("renders an aligned table with every field", () => {
    const table = formatDashboard([
      row(),
      row({
        host: "winbox",
        project: "other",
        handle: null,
        path: "C:/src/other",
        branch: "main",
        merged: "merged",
        clean: false,
        age_secs: 7260,
        window: false,
        status: "-",
        record: "untracked",
        main: true,
      }),
    ]);

    expect(table).toBe(
      [
        "HOST    PROJECT  BRANCH  MERGED    CLEAN  AGE    WINDOW  STATUS   RECORD     FLAGS  LANE/PATH",
        "local   lane     feat-a  unmerged  clean  1m     open    working  lane       -      feat-a",
        "winbox  other    main    merged    dirty  2h 1m  no      -        no record  main   C:/src/other",
        "",
      ].join("\n"),
    );
  });

  test("shows the handle when there is one and the path otherwise", () => {
    const [, withHandle, withoutHandle] = cellsOf(
      formatDashboard([row(), row({ handle: null, path: "/somewhere/else" })]),
    );
    expect(withHandle.at(-1)).toBe("feat-a");
    expect(withoutHandle.at(-1)).toBe("/somewhere/else");
  });

  test("marks stale, main and kept worktrees", () => {
    const [header, ...lines] = cellsOf(
      formatDashboard([
        row({ stale: true }),
        row({ main: true }),
        row({ kept: true }),
        row({ stale: true, kept: true }),
        row(),
      ]),
    );
    const flags = header.indexOf("FLAGS");
    expect(lines.map((line) => line[flags])).toEqual(["STALE", "main", "keep", "STALE,keep", "-"]);
  });

  test("shows unknown facts as ? and not as no", () => {
    const [header, unknown, known] = cellsOf(
      formatDashboard([
        row({ merged: null, clean: null, age_secs: null, window: null }),
        row({ merged: "squash-merged", clean: false, age_secs: 0, window: false }),
      ]),
    );
    const pick = (/** @type {string[]} */ line) =>
      ["MERGED", "CLEAN", "AGE", "WINDOW"].map((name) => line[header.indexOf(name)]);
    expect(pick(unknown)).toEqual(["?", "?", "?", "?"]);
    expect(pick(known)).toEqual(["squash-merged", "dirty", "0s", "no"]);
  });

  test("labels a detached worktree", () => {
    const [header, line] = cellsOf(formatDashboard([row({ branch: null })]));
    expect(line[header.indexOf("BRANCH")]).toBe("(detached)");
  });

  test("shows long ages in days or larger units", () => {
    const [header, days, weeks] = cellsOf(formatDashboard([row({ age_secs: 172800 }), row({ age_secs: 604800 })]));
    expect(days[header.indexOf("AGE")]).toBe("2d");
    expect(weeks[header.indexOf("AGE")]).toBe("1w");
  });

  test("labels each record kind", () => {
    const [header, ...lines] = cellsOf(
      formatDashboard([
        row({ record: "lane" }),
        row({ record: "foreign" }),
        row({ record: "forgotten" }),
        row({ record: "untracked" }),
      ]),
    );
    const record = header.indexOf("RECORD");
    expect(lines.map((line) => line[record])).toEqual([
      "lane",
      "managed elsewhere",
      "forgotten",
      "no record",
    ]);
  });

  test("keeps the order it was given", () => {
    const [, ...lines] = cellsOf(
      formatDashboard([row({ handle: "zeta" }), row({ handle: "alpha" }), row({ handle: "mid" })]),
    );
    expect(lines.map((line) => line.at(-1))).toEqual(["zeta", "alpha", "mid"]);
  });
});
