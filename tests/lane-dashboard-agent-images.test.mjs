import { expect, test } from "bun:test";
import { agentImages } from "../scripts/lib/dashboard/agent-images.mjs";
import { render } from "../scripts/lib/dashboard/render.mjs";

const images = () => agentImages(new Map([["claude", "AAAA"], ["codex", "BBBB"]]));
const rows = ["codex", "claude", "codex"].map((kind, i) => ({ id: String(i), kind, host: "local", path: "/repo", status: "working" }));
const hits = rows.map((_, value) => ({ iconX: 6, y: value + 3, value }));

test("Rex transmits a PNG once per kind and only repaints placements when necessary", () => {
  const art = images();
  const initial = art.paint(hits, rows, new Set());
  expect(initial.match(/a=t,/g)).toHaveLength(2);
  expect(initial.match(/a=p,/g)).toHaveLength(3);
  const id = initial.match(/i=(\d+);BBBB/)[1];
  expect(initial).toContain(`\x1b[4;7H\x1b_Gq=2,a=p,i=${id},p=4,c=2,r=1,C=1,z=1`);
  expect(initial).toContain(`i=${id},p=6,`);
  expect(art.paint(hits, rows, new Set([0, 2]))).toBe("");
  const repaint = art.paint(hits, rows, new Set([3]));
  expect(repaint).toContain("a=p");
  expect(repaint).not.toContain("a=t");
  const sorted = art.paint(hits, [rows[1], rows[0], rows[2]], new Set());
  expect(sorted).toContain(`i=${id},p=5,`);
  expect(art.paint([], rows, new Set())).toContain(`d=i,i=${id}`);
  expect(art.paint([], rows, new Set())).toBe("");
  expect(art.clear()).toContain(`d=I,i=${id}`);
  expect(art.clear()).toBe("");
  expect(art.paint(hits, rows, new Set())).toContain("a=t");
});

test("no image commands for missing artwork or untrusted names", () => {
  expect(agentImages(new Map()).paint(hits, rows, new Set())).toBe("");
  expect(images().paint(hits, [{ kind: "\x1b_G" }], new Set())).toBe("");
});

const art = () => new Map([["claude", "AAAA"], ["codex", "BBBB"]]);

/** Each placement as `[line, column, image]`, with the image named by its PNG. */
function placed(out, ids) {
  return [...out.matchAll(/\x1b\[(\d+);(\d+)H\x1b_Gq=2,a=p,i=(\d+),/g)]
    .map(([, line, column, id]) => [Number(line), Number(column), ids.get(id)]);
}

/** @param {string} out */
const transmitted = (out) => new Map([...out.matchAll(/a=t,f=100,i=(\d+);(\w+)/g)].map(([, id, png]) => [id, png]));

test("logos follow reordered rows and columns, and leave with a resize, a dialog or the Worktrees tab", () => {
  const icons = art();
  const images = agentImages(icons);
  const state = { tab: "agents", rows: [...rows], index: 0, agentColumns: ["number", "agent"], agentArt: icons };
  const paint = (width = 80) => {
    const { hits, lines } = render(state, width, 24);
    expect(lines.join("")).not.toContain("\x1b_G");
    return images.paint(hits, state.rows, new Set());
  };
  const first = paint();
  const ids = transmitted(first);
  expect(placed(first, ids)).toEqual([[4, 7, "BBBB"], [5, 7, "AAAA"], [6, 7, "BBBB"]]);

  state.rows = [rows[1], rows[0], rows[2]];
  expect(placed(paint(), ids)).toEqual([[4, 7, "AAAA"], [5, 7, "BBBB"], [6, 7, "BBBB"]]);

  state.agentColumns = ["agent", "number"];
  expect(placed(paint(), ids)).toEqual([[4, 4, "AAAA"], [5, 4, "BBBB"], [6, 4, "BBBB"]]);

  state.agentColumns = ["agent"];
  const narrow = paint(6);
  expect(narrow).toContain("a=d,d=i,");
  expect(placed(narrow, ids)).toEqual([]);
  expect(placed(paint(), ids)).toHaveLength(3);

  state.dialog = { kind: "help", lines: [], items: [] };
  expect(placed(paint(), ids)).toEqual([]);
  delete state.dialog;
  expect(placed(paint(), ids)).toHaveLength(3);

  state.tab = "worktrees";
  state.worktreeColumns = ["agent"];
  expect(placed(paint(), ids)).toEqual([]);
});

test("artwork that arrives late replaces each symbol without leaving it behind", () => {
  const icons = new Map();
  const images = agentImages(icons);
  const state = { tab: "agents", rows, index: 0, agentArt: icons };
  const before = render(state, 80, 24);
  expect(images.paint(before.hits, rows, new Set([3, 4, 5]))).toBe("");
  expect(before.lines.slice(3, 6).join("")).toMatch(/⬡[^]*✳[^]*⬡/);

  for (const [kind, png] of art()) icons.set(kind, png);
  const after = render(state, 80, 24);
  expect(after.lines.slice(3, 6).join("")).not.toMatch(/[⬡✳]/);
  // The screen writer erases and rewrites every line that changed.
  const dirty = new Set(after.lines.flatMap((line, y) => (line === before.lines[y] ? [] : [y])));
  expect([...dirty]).toEqual([3, 4, 5]);
  const out = images.paint(after.hits, rows, dirty);
  expect(transmitted(out).size).toBe(2);
  expect(placed(out, transmitted(out)).map(([line]) => line)).toEqual([4, 5, 6]);
  expect(images.paint(after.hits, rows, new Set())).toBe("");
});

test("artwork withdrawn while logos are shown takes them down and brings the symbols back", () => {
  const icons = art();
  const images = agentImages(icons);
  const state = { tab: "agents", rows, index: 0, agentArt: icons };
  images.paint(render(state, 80, 24).hits, rows, new Set());

  icons.clear();
  const { hits, lines } = render(state, 80, 24);
  expect(lines.slice(3, 6).join("")).toMatch(/⬡[^]*✳[^]*⬡/);
  const out = images.paint(hits, rows, new Set([3, 4, 5]));
  expect(out).toContain("a=d,d=i,");
  expect(out).not.toContain("a=p");
  expect(images.paint(hits, rows, new Set())).toBe("");
});

test("a full project name yields space to Session, Tab and Title at 80 columns", () => {
  const state = {
    tab: "agents", index: 0,
    rows: [{ ...rows[0], project: "tableprobe", branch: "main", sessionName: "Alpha", tabName: "Zebra", title: "Ready" }],
  };
  for (const [agentArt, icon] of [[undefined, "⬡"], [art(), "     "]]) {
    const { lines } = render({ ...state, agentArt }, 80, 24);
    for (const label of ["Agent", "Session", "Tab", "Title"]) expect(lines[2]).toContain(label);
    for (const value of [icon, "Alpha", "Zebra", "Ready"]) expect(lines[3]).toContain(value);
  }
});
