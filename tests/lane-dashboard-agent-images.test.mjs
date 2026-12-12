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

test("the actual layout places images beside labels and drops them under dialogs and on Worktrees", () => {
  const state = { tab: "agents", rows, index: 0, agentColumns: ["agent", "number"] };
  const show = () => {
    const { hits, lines } = render(state, 80, 24);
    expect(lines.join("")).not.toContain("\x1b_G");
    return hits.filter(hit => hit.iconX !== undefined);
  };
  const original = show();
  expect(original).toHaveLength(3);
  state.agentColumns.reverse();
  expect(show()[0].iconX).toBeGreaterThan(original[0].iconX);
  state.dialog = { kind: "help", lines: [], items: [] };
  expect(show()).toHaveLength(0);
  delete state.dialog;
  state.agentColumns = ["number"];
  expect(show()).toHaveLength(0);
  state.tab = "worktrees";
  state.worktreeColumns = ["agent"];
  expect(show()).toHaveLength(0);
});

test("a full project name yields space to Session, Tab and Title at 80 columns", () => {
  const state = {
    tab: "agents", index: 0,
    rows: [{ ...rows[0], project: "tableprobe", branch: "main", sessionName: "Alpha", tabName: "Zebra", title: "Ready" }],
  };
  const { lines } = render(state, 80, 24);
  for (const label of ["Agent", "Session", "Tab", "Title"]) expect(lines[2]).toContain(label);
  for (const value of ["CX", "Alpha", "Zebra", "Ready"]) expect(lines[3]).toContain(value);
});
