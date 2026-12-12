import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { agyPath, updateAgy } from "./antigravity.mjs";
import { extension, MARKER } from "./extensions.mjs";
import { museChanges } from "./muse.mjs";
import { submitPath, updateSubmit } from "./submit.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";
const extensions = new Set(["pi", "omp", "opencode"]);
const windows = process.platform === "win32";

async function present(kind, env) {
  const suffixes = windows ? [".exe", ".cmd", ".bat", ".ps1"] : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":")) {
    if (!isAbsolute(dir)) continue;
    for (const suffix of suffixes) {
      try {
        await access(join(dir, kind + suffix), constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

async function read(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Expected a regular configuration file");
    return await readFile(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function replace(path, before, content) {
  if (before === content) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    if (content !== null) await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    if (await read(path) !== before) throw new Error("Configuration changed during update");
    if (content === null) await unlink(path);
    else await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

function shellCommand(node, recorder, kind) {
  const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'";
  if (!windows) return [node, recorder, kind].map(quote).join(" ");
  if (kind === "muse") {
    // Muse on Windows passes embedded double quotes literally to the hook command.
    return "node -e import(require('node:url').pathToFileURL(process.env.HOME+'/.local/share/lane/prompt-hooks/record.mjs')) lane muse";
  }
  if (/["$%`!\r\n]/.test(recorder)) throw new Error("Cannot quote the hook path");
  return 'node "' + recorder.replaceAll("\\", "/") + '" ' + kind;
}

function vibe(before, command, enabled) {
  const block = [
    "# lane-prompt-hook v1", "[[hooks]]", 'name = "lane-prompt-history"', 'type = "pre_agent"',
    'match = "main"', "command = " + JSON.stringify(command), "timeout = 5", "# end lane-prompt-hook", "",
  ].join("\n");
  if (before?.includes(block)) return enabled ? before : before.replace(block, "") || null;
  if (before?.includes("lane-prompt-history")) throw new Error("Vibe hook edited");
  if (!enabled) return before;
  return (before ? before + (before.endsWith("\n") ? "" : "\n") : "") + block;
}

async function plan(kind, options, marker, read) {
  const { home, command, enabled, refresh } = options;
  const old = marker?.command ?? command;
  if (extensions.has(kind)) {
    const { path, content } = extension(kind, options);
    const before = await read(path);
    if (refresh && before === null) return null;
    if (before !== null && before !== content && digest(before) !== marker?.digest) throw new Error("Custom extension");
    return { files: [{ path, content: enabled ? content : null }], digest: digest(content) };
  }
  if (kind === "muse") {
    if (refresh && (await museChanges({ ...options, command: old, read })).length) return null;
    return { files: await museChanges({ ...options, read }) };
  }
  if (kind === "vibe") {
    const path = join(home, ".vibe", "hooks.toml");
    let text = await read(path);
    if (refresh && vibe(text, old, true) !== text) return null;
    if (old !== command) text = vibe(text, old, false);
    return { files: [{ path, content: vibe(text, command, enabled) }] };
  }
  const path = kind === "agy" ? agyPath(options) : submitPath(kind, options);
  if (!path) return null;
  const before = await read(path);
  const config = before === null ? {} : JSON.parse(before.replace(/^\uFEFF/, ""));
  const original = JSON.stringify(config);
  if (!config || Array.isArray(config) || typeof config !== "object") throw new Error("Invalid settings");
  const update = kind === "agy" ? updateAgy : updateSubmit.bind(null, kind);
  // A routine upgrade must not restore a deleted or disabled hook.
  if (refresh && original !== JSON.stringify(update(config, old, true))) return null;
  const current = old === command ? config : update(config, old, false);
  const updated = update(current, command, enabled);
  const content = original === JSON.stringify(updated) ? before : json(updated);
  return { files: [{ path, content }] };
}

export async function configure({ home, env }, kind, action, dryRun = false) {
  const dir = join(home, ".local", "share", "lane", "prompt-hooks");
  const recorder = join(dir, "record.mjs");
  const flag = join(dir, kind + ".enabled");
  const node = process.execPath;
  const enabled = action !== "remove";
  const refresh = action === "refresh";
  const original = new Map();
  const snapshot = async path => {
    if (!original.has(path)) original.set(path, await read(path));
    return original.get(path);
  };
  try {
    const before = await snapshot(flag);
    if (!before && !(await present(kind, env))) return { status: "unavailable", note: "CLI not on PATH" };
    const marker = before ? JSON.parse(before) : null;
    const command = !enabled && marker?.command ? marker.command : shellCommand(node, recorder, kind);
    const changes = await plan(kind, { home, env, node, recorder, command, enabled, refresh }, marker, snapshot);
    if (!changes && refresh) return { status: "skipped", note: "Hook disabled or changed" };
    if (!changes) return { status: "unavailable", note: "No supported submission event" };
    const code = await readFile(new URL("./record.mjs", import.meta.url), "utf8");
    const existing = await snapshot(recorder);
    if (enabled && existing !== null && existing.split(/\r?\n/, 1)[0] !== MARKER) throw new Error("Custom recorder");
    const files = changes.files;
    const toggle = { path: flag, content: enabled ? json({ command, digest: changes.digest }) : null };
    if (enabled) files.unshift({ path: recorder, content: code }, toggle);
    else files.push(toggle);
    const pending = [];
    for (const file of files) {
      if (await snapshot(file.path) !== file.content) pending.push(file);
    }
    const note = kind === "codex" && enabled ? "Check trust in /hooks" : undefined;
    if (action === "status") return { status: !pending.length ? "installed" : marker ? "outdated" : "absent", note };
    if (dryRun) return { status: pending.length ? "would " + action : enabled ? "installed" : "absent", note };
    const written = [];
    try {
      for (const file of pending) {
        await replace(file.path, original.get(file.path), file.content);
        written.push(file);
      }
    } catch (err) {
      for (const file of written.reverse()) await replace(file.path, file.content, original.get(file.path));
      throw err;
    }
    return { status: enabled ? "installed" : "removed", note };
  } catch (err) {
    return { status: "error", note: "Check hook configuration and permissions (" + (err.code ?? err.name) + ")" };
  }
}
