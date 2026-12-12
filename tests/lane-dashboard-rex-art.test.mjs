import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

import { loadRexArt } from "../scripts/lib/dashboard/rex-art.mjs";

const REX = { REX_BLOCK: "block:test" };
const BUNDLE = "/Applications/Rex.app/Contents/Resources/SuperBlockIcons_SuperBlockIcons.bundle";

/** Bytes with a PNG signature; the loader reads no further. */
const png = (tail = "synthetic") =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]).toString("base64");

/** @type {string[]} */
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rm(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
});

/**
 * A fresh home directory, with `rex-icons.json` holding `file` when one is given.
 * @param {string} [file]
 */
async function homeWith(file) {
  const home = await mkdtemp(join(tmpdir(), "lane-rex-art-"));
  tempDirs.push(home);
  if (file !== undefined) {
    await mkdir(join(home, ".config", "lane"), { recursive: true });
    await writeFile(join(home, ".config", "lane", "rex-icons.json"), file);
  }
  return home;
}

/** @param {unknown} icons */
async function fromFile(icons, light = false) {
  return loadRexArt(REX, light, { platform: "linux", home: await homeWith(JSON.stringify(icons)) });
}

/** A macOS host whose app answers with `output`, recording each call. */
async function mac(output = JSON.stringify({ claude: png() })) {
  /** @type {string[][]} */
  const calls = [];
  const run = async (/** @type {string[]} */ args) => {
    calls.push(args);
    return output;
  };
  return { calls, system: { platform: /** @type {const} */ ("darwin"), bundle: await homeWith(), run } };
}

describe("when Rex art loads", () => {
  test.each([
    ["in a Rex block", { REX_BLOCK: "block:test" }, 1],
    ["in a layer opened from a Rex block", { LANE_REX_ORIGIN_BLOCK: "block:test" }, 1],
    ["outside Rex", {}, 0],
    ["with a blank block id", { REX_BLOCK: "  " }, 0],
    ["in tmux nested in Rex", { REX_BLOCK: "block:test", TMUX: "/tmp/tmux-1/default,1,0" }, 0],
  ])("%s", async (_name, env, size) => {
    const { calls, system } = await mac();
    expect((await loadRexArt(env, false, system)).size).toBe(size);
    expect(calls.length).toBe(size);
  });

  test("never asks for the app when it is not installed", async () => {
    const { calls, system } = await mac();
    const bundle = join(system.bundle, "missing.bundle");
    expect(await loadRexArt(REX, false, { ...system, bundle })).toEqual(new Map());
    expect(calls).toEqual([]);
  });

  test("asks the app to draw differently for a light background", async () => {
    const { calls, system } = await mac();
    await loadRexArt(REX, false, system);
    await loadRexArt(REX, true, system);
    expect(calls[0]).not.toEqual(calls[1]);
  });

  test.each([
    ["output that is not JSON", "execution error"],
    ["a JSON null", "null"],
  ])("is empty for %s from the app", async (_name, output) => {
    const { system } = await mac(output);
    expect(await loadRexArt(REX, false, system)).toEqual(new Map());
  });

  test("is empty when drawing fails or times out", async () => {
    const { system } = await mac();
    const run = () => Promise.reject(new Error("timed out"));
    expect(await loadRexArt(REX, false, { ...system, run })).toEqual(new Map());
  });
});

describe("the user icon file", () => {
  const icons = { dark: { claude: png("dark"), muse: png("muse") }, light: { claude: png("light") } };

  test("supplies the theme that was asked for", async () => {
    expect(await fromFile(icons)).toEqual(new Map([["claude", png("dark")], ["muse", png("muse")]]));
    expect(await fromFile(icons, true)).toEqual(new Map([["claude", png("light")]]));
  });

  test("is not read on macOS, where the app is the source", async () => {
    const home = await homeWith(JSON.stringify({ dark: { codex: png() } }));
    const { system } = await mac();
    expect([...(await loadRexArt(REX, false, { ...system, home })).keys()]).toEqual(["claude"]);
  });

  test.each([
    ["an unknown kind", "editor", png()],
    ["an inherited property name", "__proto__", png()],
    ["a value that is not text", "codex", 7],
    ["an empty value", "codex", ""],
    ["a terminal escape after the image", "codex", `${png()}\u001b\\\u001b]0;x\u0007`],
    ["a line break", "codex", `${png()}\n`],
    ["padding in the middle", "codex", `${png().slice(0, -4)}=AAA`],
    ["a truncated quantum", "codex", png().slice(0, -1)],
    ["bytes that are not a PNG", "codex", Buffer.from("GIF89a synthetic").toString("base64")],
    ["more than one graphics chunk", "codex", png("x".repeat(3_000))],
  ])("drops %s and keeps the rest", async (_name, key, value) => {
    const file = `{"dark":{"claude":${JSON.stringify(png())},${JSON.stringify(key)}:${JSON.stringify(value)}}}`;
    const loaded = await loadRexArt(REX, false, { platform: "linux", home: await homeWith(file) });
    expect([...loaded.keys()]).toEqual(["claude"]);
  });

  test("keeps an icon of exactly one graphics chunk", async () => {
    const full = png("x".repeat(2_992));
    expect(full.length).toBe(4_000);
    expect(await fromFile({ dark: { claude: full } })).toEqual(new Map([["claude", full]]));
  });

  test.each([
    ["is absent", undefined],
    ["is not JSON", "{"],
    ["holds null", "null"],
    ["has no section for the theme", JSON.stringify({ light: { claude: png() } })],
    ["has a section that is not an object", JSON.stringify({ dark: "claude" })],
    ["is larger than 150 KB", JSON.stringify({ dark: { claude: png() }, pad: "x".repeat(150 * 1024) })],
  ])("gives nothing when the file %s", async (_name, file) => {
    expect(await loadRexArt(REX, false, { platform: "linux", home: await homeWith(file) })).toEqual(new Map());
  });

  test("gives nothing when the path is a directory", async () => {
    const home = await homeWith();
    await mkdir(join(home, ".config", "lane", "rex-icons.json"), { recursive: true });
    expect(await loadRexArt(REX, false, { platform: "linux", home })).toEqual(new Map());
  });

  test("is only read", async () => {
    const home = await homeWith(JSON.stringify(icons));
    await loadRexArt(REX, false, { platform: "linux", home });
    expect(await readdir(join(home, ".config", "lane"))).toEqual(["rex-icons.json"]);
  });
});

/**
 * The pixels of an 8-bit RGBA PNG, as `[red, green, blue, alpha]`.
 * @param {string} data
 */
function pixels(data) {
  const bytes = Buffer.from(data, "base64");
  const chunks = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    chunks.push({ type: bytes.toString("latin1", at + 4, at + 8), body: bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)) });
  }
  const header = /** @type {Buffer} */ (chunks.find((chunk) => chunk.type === "IHDR")?.body);
  const [width, height, depth, color] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9]];
  expect([width, height, depth, color]).toEqual([40, 40, 8, 6]);
  const raw = inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.body)));
  const stride = width * 4;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? out[y * stride + x - 4] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const corner = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      const guess = left + up - corner;
      const paeth = [left, up, corner].reduce((best, next) => (Math.abs(guess - next) < Math.abs(guess - best) ? next : best));
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      out[y * stride + x] = raw[y * (stride + 1) + 1 + x] + predicted;
    }
  }
  return Array.from({ length: width * height }, (_, index) => [...out.subarray(index * 4, index * 4 + 4)]);
}

/** Only reads the installed app's resources. */
describe.skipIf(process.platform !== "darwin" || !existsSync(BUNDLE))("the installed Rex app", () => {
  const kinds = ["agy", "claude", "codex", "copilot", "gemini", "grok", "kiro-cli", "omp", "opencode", "pi", "vibe"];

  test.each([
    ["dark", false, (/** @type {number} */ level) => level > 200],
    ["light", true, (/** @type {number} */ level) => level < 60],
  ])("draws every glyph to show on a %s background", async (_theme, light, readable) => {
    const art = await loadRexArt(REX, light);
    expect([...art.keys()].sort()).toEqual(kinds);
    for (const [kind, data] of art) {
      const solid = pixels(data).filter(([, , , alpha]) => alpha === 255);
      expect(solid.length, kind).toBeGreaterThan(0);
      expect(solid.every(([red, green, blue]) => [red, green, blue].every(readable)), kind).toBe(true);
    }
  });
});
