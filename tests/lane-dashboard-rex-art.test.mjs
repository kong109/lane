import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";

import { AGENT_COLORS } from "../scripts/lib/dashboard/agent-colors.mjs";
import { loadRexArt } from "../scripts/lib/dashboard/rex-art.mjs";

const REX = { REX_BLOCK: "block:test" };
const BUNDLE = "/Applications/Rex.app/Contents/Resources/SuperBlockIcons_SuperBlockIcons.bundle";

/** Bytes with a PNG signature; the loader reads no further. */
const png = (tail = "synthetic") =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]).toString("base64");

/** The alpha of one 40px icon, as the app answers it. */
const mask = (alpha = 255, size = 1_600) => Buffer.alloc(size, alpha).toString("base64");

/** @param {number[]} color */
const luma = ([red, green, blue]) => 0.2126 * red + 0.7152 * green + 0.0722 * blue;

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
async function mac(output = JSON.stringify({ claude: mask() })) {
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

  test("gives each mask its kind's color and keeps its alpha", async () => {
    const { system } = await mac(JSON.stringify({ claude: mask(128), muse: mask(7) }));
    const art = await loadRexArt(REX, false, system);
    expect(new Set(pixels(art.get("claude")).map(String))).toEqual(new Set([String([...AGENT_COLORS.claude, 128])]));
    expect(new Set(pixels(art.get("muse")).map(String))).toEqual(new Set([String([...AGENT_COLORS.muse, 7])]));
  });

  test("darkens a pale color only for a light background", async () => {
    const { system } = await mac(JSON.stringify({ agy: mask() }));
    // The top middle of the Antigravity mark is its yellow.
    const crown = async (/** @type {boolean} */ light) =>
      pixels((await loadRexArt(REX, light, system)).get("agy"))[2 * 40 + 20];
    expect(await crown(false)).toEqual([255, 228, 50, 255]);
    expect(luma(await crown(true))).toBeLessThanOrEqual(181);
  });

  test("drops what is not one icon of alpha and keeps the rest", async () => {
    const answer = { claude: mask(), codex: 7, pi: mask(255, 1_599), grok: "", editor: mask() };
    const { system } = await mac(JSON.stringify(answer));
    expect([...(await loadRexArt(REX, false, system)).keys()]).toEqual(["claude"]);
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
 * @param {string | undefined} data
 */
function pixels(data) {
  const bytes = Buffer.from(data ?? "", "base64");
  const chunks = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    const end = at + 8 + bytes.readUInt32BE(at);
    expect(bytes.readUInt32BE(end)).toBe(crc32(bytes.subarray(at + 4, end)));
    chunks.push({ type: bytes.toString("latin1", at + 4, at + 8), body: bytes.subarray(at + 8, end) });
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
  const kinds = ["agy", "claude", "codex", "copilot", "gemini", "grok", "kiro-cli", "muse", "omp", "opencode", "pi", "vibe"];

  test.each([
    ["dark", false, (/** @type {number} */ level) => level >= 79],
    ["light", true, (/** @type {number} */ level) => level <= 181],
  ])("draws every agent in its color to show on a %s background", async (_theme, light, readable) => {
    const art = await loadRexArt(REX, light);
    expect([...art.keys()].sort()).toEqual(kinds);
    for (const [kind, data] of art) {
      const drawn = pixels(data).filter(([, , , alpha]) => alpha > 0);
      const solid = drawn.filter(([, , , alpha]) => alpha === 255);
      expect(solid.length, kind).toBeGreaterThan(0);
      expect(solid.every((pixel) => readable(luma(pixel))), kind).toBe(true);
      if (kind === "agy") continue;
      const colors = new Set(drawn.map((pixel) => String(pixel.slice(0, 3))));
      expect(colors.size, kind).toBe(1);
      const brand = AGENT_COLORS[/** @type {keyof typeof AGENT_COLORS} */ (kind)];
      if (readable(luma(brand))) expect([...colors], kind).toEqual([String(brand)]);
    }
  });

  test("draws agy in the four Antigravity colors where the mark has them", async () => {
    const image = pixels((await loadRexArt(REX)).get("agy"));
    /** The middle of the solid pixels that match. */
    const middle = (/** @type {(red: number, green: number, blue: number) => boolean} */ matches) => {
      const at = image.flatMap(([red, green, blue, alpha], index) =>
        alpha === 255 && matches(red, green, blue) ? [[index % 40, Math.floor(index / 40)]] : [],
      );
      expect(at.length).toBeGreaterThan(5);
      return { x: at.reduce((sum, [x]) => sum + x, 0) / at.length, y: at.reduce((sum, [, y]) => sum + y, 0) / at.length };
    };
    const blue = middle((r, g, b) => b > 180 && r < 110 && g < 170);
    const green = middle((r, g, b) => g > 140 && r < 110 && b < 140);
    const red = middle((r, g, b) => r > 200 && g < 120 && b < 120);
    const yellow = middle((r, g, b) => r > 200 && g > 170 && b < 110);
    expect(green.x).toBeLessThan(yellow.x);
    expect(yellow.x).toBeLessThan(red.x);
    expect(yellow.y).toBeLessThan(Math.min(green.y, red.y));
    expect(blue.y).toBeGreaterThan(Math.max(green.y, red.y));
  });

  test("draws muse as two open loops that cross", async () => {
    const image = pixels((await loadRexArt(REX)).get("muse"));
    const alphaAt = (/** @type {number} */ x) => image[20 * 40 + x][3];
    expect(alphaAt(20)).toBeGreaterThan(0);
    expect([alphaAt(10), alphaAt(30)]).toEqual([0, 0]);
  });
});
