import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");

function read(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Refusing to replace ${path}`);
  return readFileSync(path, "utf8");
}

function publish(path, before, text) {
  if (before === text) return;
  const temp = path + "." + randomUUID();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
  try {
    if (read(path) !== before) throw new Error(`File changed during install: ${path}`);
    renameSync(temp, path);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}

function installRex(home, scripts, requested) {
  const base = process.platform === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
  const init = process.env.REX_CONFIG || join(base || join(home, ".config"), "rex", "init.lua");
  if (!isAbsolute(init)) {
    if (requested) throw new Error("Rex configuration path must be absolute");
    return;
  }
  const path = join(dirname(init), "lane-dashboard.lua");
  const module = join(scripts, "rex", "lane-dashboard.lua");
  if (!lstatSync(module, { throwIfNoEntry: false })) return;
  const exe = process.platform === "win32" ? "rex.exe" : "rex";
  const found = (process.env.PATH || "").split(delimiter)
    .some(dir => isAbsolute(dir) && lstatSync(join(dir, exe), { throwIfNoEntry: false }));
  if (!requested && !found && !lstatSync(init, { throwIfNoEntry: false })) return;
  for (const file of [init, path]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      process.stderr.write(`Kept non-regular Rex file at ${file}\n`);
      return;
    }
  }
  const previous = read(path);
  const prefix = "-- Installed by Lane ";
  const lua = readFileSync(module, "utf8");
  const body = previous?.slice(previous.indexOf("\n") + 1);
  // The stock script in v0.3.0 through v0.3.4 bound Shift+Cmd+D inside the module.
  const legacy = previous !== null && hash(previous.replaceAll("\r\n", "\n")) ===
    "75e43831dba97562d2278a7d8c0b35d7bfe131882b392013fed3a29c5debe0d2";
  if (previous !== null && !legacy && previous !== lua && !previous.startsWith(prefix + hash(body) + "\n")) {
    process.stderr.write(`Kept custom Rex script at ${path}\n`);
    return;
  }
  const prior = read(init);
  const config = prior ?? "";
  const first = previous === null || legacy;
  const loaded = /^\s*require\s*\(?\s*["']lane-dashboard["']/m.test(config);
  const lines = [];
  if ((first || requested) && !loaded) lines.push('require("lane-dashboard")');
  if ((first || lines.length) && !/(?:cmd\+shift|shift\+cmd)\+k["']|["']lane_dashboard["']/i.test(config)) {
    lines.push('rex.bind("shift+cmd+k", "lane_dashboard")');
  }
  publish(path, previous, prefix + hash(lua) + "\n" + lua);
  if (lines.length) {
    const newline = config.includes("\r\n") ? "\r\n" : "\n";
    publish(init, prior, config + (config && !config.endsWith("\n") ? newline : "") + lines.join(newline) + newline);
  }
  if (requested || first) process.stdout.write("Installed Rex action lane_dashboard. Reload the Rex configuration to use it.\n");
}

export async function installIntegrations(home, scripts, args) {
  if (!args.includes("--no-rex")) installRex(home, scripts, args.includes("--rex"));
  const root = join(home, ".local", "share", "lane", "prompt-hooks");
  const all = args.includes("--prompt-hooks");
  if (!all && !lstatSync(root, { throwIfNoEntry: false })) return;
  const load = path => import(pathToFileURL(join(scripts, "lib", path)).href);
  const { KNOWN_AGENT_KINDS } = await load("agents.mjs");
  const { configure } = await load("prompt-hooks/install.mjs");
  const failed = [];
  for (const kind of KNOWN_AGENT_KINDS) {
    if (!all && !lstatSync(join(root, kind + ".enabled"), { throwIfNoEntry: false })) continue;
    const result = await configure({ home, env: process.env }, kind, all ? "install" : "refresh");
    if (result.status === "error") failed.push(kind);
    if (result.status !== "unavailable") process.stdout.write(`Prompt hook ${kind}: ${result.status} ${result.note ?? ""}\n`);
  }
  if (failed.length) throw new Error("Check prompt hook configuration for " + failed.join(", "));
}
