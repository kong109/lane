/**
 * The agent glyphs of the Rex sidebar, as small PNGs the dashboard can draw with Kitty graphics.
 *
 * On macOS they are drawn from the installed Rex.app, so lane ships no artwork. Other hosts may
 * supply their own in `~/.config/lane/rex-icons.json`: `{"dark": {"claude": "<base64 PNG>"}, "light": {}}`.
 * Nothing here writes a file or uses the network.
 */
import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { KNOWN_AGENT_KINDS } from "../agents.mjs";

const BUNDLE = "/Applications/Rex.app/Contents/Resources/SuperBlockIcons_SuperBlockIcons.bundle";
const TIMEOUT_MS = 3_000;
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
 * JXA for `osascript`. The Rex artwork is one flat color (black, or white for some glyphs) that
 * Rex tints when it draws, so only its alpha is kept and the ink is painted over it.
 */
const SCRIPT = `function run(argv) {
  ObjC.import("AppKit");
  const glyphs = ${JSON.stringify(GLYPHS)};
  const bundle = $.NSBundle.bundleWithPath(argv[0]);
  const ink = $.NSColor.colorWithDeviceWhiteAlpha(Number(argv[1]), 1);
  const area = $.NSMakeRect(0, 0, 40, 40);
  const icons = {};
  for (const kind of Object.keys(glyphs)) {
    const image = bundle.imageForResource("block-glyph-" + glyphs[kind]);
    if (image.isNil()) continue;
    const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, 40, 40, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
    $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
    image.drawInRect(area);
    ink.set;
    $.NSRectFillUsingOperation(area, $.NSCompositingOperationSourceAtop);
    const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
    icons[kind] = ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  }
  return JSON.stringify(icons);
}`;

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
    const ink = light ? "0.15" : "0.9";
    return keepIcons(JSON.parse(await run(["-l", "JavaScript", "-e", SCRIPT, bundle, ink])));
  } catch {
    return new Map();
  }
}
