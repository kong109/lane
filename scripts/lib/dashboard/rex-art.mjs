/**
 * The agent glyphs of the Rex sidebar, as small PNGs the dashboard can draw with Kitty graphics.
 *
 * On macOS they are drawn in each agent's color from the installed Rex.app, except muse, which
 * Rex lacks and which is stroked here, so lane ships no artwork. Other hosts may supply their own
 * in `~/.config/lane/rex-icons.json`: `{"dark": {"claude": "<base64 PNG>"}, "light": {}}`.
 * Nothing here writes a file or uses the network.
 */
import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { KNOWN_AGENT_KINDS } from "../agents.mjs";
import { AGENT_COLORS } from "./agent-colors.mjs";

const BUNDLE = "/Applications/Rex.app/Contents/Resources/SuperBlockIcons_SuperBlockIcons.bundle";
const TIMEOUT_MS = 3_000;
const SIZE = 40;
const MAX_FILE_BYTES = 150 * 1024;
/** Keeps each icon within one Kitty graphics chunk. */
const MAX_ICON_CHARS = 4_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Agent kind to Rex glyph name. Rex has no muse glyph. */
const GLYPHS = {
  claude: "claude", codex: "codex", opencode: "opencode", pi: "pi", omp: "omp", grok: "grok",
  gemini: "gemini", copilot: "copilot", agy: "antigravity", "kiro-cli": "kiro", vibe: "mistral",
};

/**
 * The other colors of the Antigravity mark, laid over its blue: `[color, x, y, solid, fade]`,
 * round spots on the icon with y downward, solid to the first radius and gone at the second.
 */
const AGY_SPOTS = /** @type {const} */ ([
  [[0, 185, 92], 8, 15, 5, 17],
  [[252, 65, 61], 31, 13, 5, 17],
  [[255, 228, 50], 20, 2, 4, 14],
]);

/**
 * JXA for `osascript`. It answers with the alpha of each icon, one byte per pixel from the top
 * row, as base64. The Rex artwork is one flat color that Rex tints when it draws, so alpha is
 * all there is to take from it. The color is added here: PNGs that macOS encodes vary in color
 * along every edge, which pushes some glyphs past one graphics chunk.
 */
const SCRIPT = `function run(argv) {
  ObjC.import("AppKit");
  const glyphs = ${JSON.stringify(GLYPHS)};
  const bundle = $.NSBundle.bundleWithPath(argv[0]);
  const masks = {};
  const mask = (kind, draw) => {
    const alpha = $.NSMutableData.dataWithLength(${SIZE * SIZE});
    const canvas = $.CGBitmapContextCreate(alpha.mutableBytes, ${SIZE}, ${SIZE}, 8, ${SIZE}, null, $.kCGImageAlphaOnly);
    $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithCGContextFlipped(canvas, false));
    draw();
    masks[kind] = ObjC.unwrap(alpha.base64EncodedStringWithOptions(0));
  };
  for (const kind of Object.keys(glyphs)) {
    const image = bundle.imageForResource("block-glyph-" + glyphs[kind]);
    if (!image.isNil()) mask(kind, () => image.drawInRect($.NSMakeRect(0, 0, ${SIZE}, ${SIZE})));
  }
  mask("muse", () => {
    const loop = $.NSBezierPath.bezierPath;
    const curve = (x1, y1, x2, y2, x, y) =>
      loop.curveToPointControlPoint1ControlPoint2($.NSMakePoint(x, y), $.NSMakePoint(x1, y1), $.NSMakePoint(x2, y2));
    loop.moveToPoint($.NSMakePoint(3, 17));
    curve(3, 26, 6, 31, 12, 31);
    curve(19, 31, 23, 10, 29, 10);
    curve(33, 10, 37, 13, 37, 18);
    curve(37, 26, 33, 31, 28, 31);
    curve(21, 31, 17, 10, 11, 10);
    curve(6, 10, 3, 13, 3, 17);
    loop.closePath;
    loop.lineWidth = 4.5;
    loop.lineJoinStyle = $.NSLineJoinStyleRound;
    loop.stroke;
  });
  return JSON.stringify(masks);
}`;

/**
 * @param {readonly number[]} from `[red, green, blue]`
 * @param {readonly number[]} to
 * @param {number} share of `to`, 0 to 1
 */
function blend(from, to, share) {
  return from.map((channel, i) => Math.round(channel + (to[i] - channel) * share));
}

/**
 * `color`, darkened for a light background or whitened for a dark one only as far as it takes
 * to show there.
 *
 * @param {readonly number[]} color
 * @param {boolean} light
 */
function visible(color, light) {
  const luma = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
  const [end, limit] = light ? [0, 180] : [255, 80];
  if (light ? luma <= limit : luma >= limit) return color;
  return blend(color, [end, end, end], (limit - luma) / (end - luma));
}

/**
 * The color of each pixel of a kind's icon.
 *
 * @param {string} kind
 * @param {boolean} light
 * @returns {(x: number, y: number) => readonly number[]}
 */
function paint(kind, light) {
  const base = visible(AGENT_COLORS[kind], light);
  if (kind !== "agy") return () => base;
  const spots = AGY_SPOTS.map(([color, ...spot]) => /** @type {const} */ ([visible(color, light), ...spot]));
  return (x, y) =>
    spots.reduce((under, [over, cx, cy, solid, fade]) => {
      const share = Math.min(1, Math.max(0, (fade - Math.hypot(x - cx, y - cy)) / (fade - solid)));
      return blend(under, over, share);
    }, base);
}

/** @param {Buffer} bytes */
function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/**
 * @param {string} type
 * @param {Buffer} body
 */
function chunk(type, body) {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
}

/**
 * @param {Buffer} alpha
 * @param {ReturnType<typeof paint>} colorAt
 * @returns {string} a base64 RGBA PNG
 */
function encodeIcon(alpha, colorAt) {
  const stride = SIZE * 4 + 1; // each row starts with its filter type, 0 for none
  const rows = Buffer.alloc(SIZE * stride);
  alpha.forEach((opacity, at) => {
    const x = at % SIZE;
    const y = (at - x) / SIZE;
    if (opacity > 0) rows.set([...colorAt(x + 0.5, y + 0.5), opacity], y * stride + 1 + x * 4);
  });
  const header = Buffer.from([0, 0, 0, SIZE, 0, 0, 0, SIZE, 8, 6, 0, 0, 0]); // 8-bit RGBA
  const chunks = [chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))];
  return Buffer.concat([PNG_SIGNATURE, ...chunks]).toString("base64");
}

/**
 * Color the masks `SCRIPT` answered with.
 *
 * @param {any} masks
 * @param {boolean} light
 */
function colorIcons(masks, light) {
  /** @type {Record<string, string>} */
  const icons = {};
  for (const kind of KNOWN_AGENT_KINDS) {
    const mask = masks[kind];
    if (typeof mask !== "string" || !Object.hasOwn(AGENT_COLORS, kind)) continue;
    const alpha = Buffer.from(mask, "base64");
    if (alpha.length === SIZE * SIZE) icons[kind] = encodeIcon(alpha, paint(kind, light));
  }
  return icons;
}

/**
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function osascript(args) {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", args, { timeout: TIMEOUT_MS, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * The entries of `icons` that name an agent kind and hold a PNG short enough to send.
 * Anything else is dropped, so nothing but base64 reaches the terminal.
 *
 * @param {unknown} icons
 * @returns {Map<string, string>}
 */
function keepIcons(icons) {
  /** @type {Map<string, string>} */
  const kept = new Map();
  if (icons === null || typeof icons !== "object") return kept;
  for (const kind of KNOWN_AGENT_KINDS) {
    if (!Object.hasOwn(icons, kind)) continue;
    const data = /** @type {Record<string, unknown>} */ (icons)[kind];
    if (typeof data !== "string" || data.length > MAX_ICON_CHARS) continue;
    if (data.length % 4 !== 0 || !BASE64.test(data)) continue;
    if (!Buffer.from(data, "base64").subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) continue;
    kept.set(kind, data);
  }
  return kept;
}

/**
 * @param {string} home
 * @param {"dark" | "light"} theme
 * @returns {Promise<unknown>}
 */
async function readUserIcons(home, theme) {
  const file = join(home, ".config", "lane", "rex-icons.json");
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
  return JSON.parse(await readFile(file, "utf8"))?.[theme];
}

/**
 * Load the icons for agent kinds, drawn for a dark or a light background. The map is empty
 * outside Rex, inside tmux (which would swallow the graphics), and on any failure.
 *
 * @param {Record<string, string | undefined>} env
 * @param {boolean} [light]
 * @param {{ platform?: NodeJS.Platform, home?: string, bundle?: string, run?: (args: string[]) => Promise<string> }} [system]
 *   stands in for this machine in tests
 * @returns {Promise<Map<string, string>>} agent kind to base64 PNG
 */
export async function loadRexArt(env, light = false, system = {}) {
  try {
    if (!env.REX_BLOCK?.trim() && !env.LANE_REX_ORIGIN_BLOCK?.trim()) return new Map();
    if (env.TMUX?.trim()) return new Map();
    const { platform = process.platform, home = homedir(), bundle = BUNDLE, run = osascript } = system;
    if (platform !== "darwin") return keepIcons(await readUserIcons(home, light ? "light" : "dark"));
    await access(bundle);
    return keepIcons(colorIcons(JSON.parse(await run(["-l", "JavaScript", "-e", SCRIPT, bundle])), light));
  } catch {
    return new Map();
  }
}
