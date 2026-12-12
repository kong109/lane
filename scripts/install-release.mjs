import {
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const windows = process.platform === "win32";
const launcherHeader = windows ? "@echo off" : "#!/bin/sh";
const launcherMarker = windows ? "rem pstack-lane-launcher" : "# pstack-lane-launcher";
const tagPattern = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

function releaseVersion(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid lane release directory");
  const manifestPath = join(dir, "package.json");
  const scripts = join(dir, "scripts");
  if (
    !lstatSync(manifestPath).isFile() ||
    !lstatSync(scripts).isDirectory() ||
    !lstatSync(join(scripts, "lane.mjs")).isFile() ||
    !lstatSync(join(scripts, "api.mjs")).isFile()
  ) {
    throw new Error("invalid lane source archive");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const version = `v${manifest.version}`;
  if (manifest.name !== "lane" || !tagPattern.test(version)) {
    throw new Error("invalid lane source archive");
  }
  return version;
}

function* runtimeEntries(source, relative) {
  const path = join(source, relative);
  const entry = lstatSync(path);
  if (entry.isDirectory()) {
    yield { relative, directory: true };
    for (const name of readdirSync(path)) {
      yield* runtimeEntries(source, join(relative, name));
    }
  } else if (entry.isFile()) {
    yield { relative, directory: false };
  } else {
    throw new Error(`invalid lane source archive entry: ${relative}`);
  }
}

function matchesReleaseEntry(source, releaseDir, { relative, directory }) {
  const path = join(releaseDir, relative);
  const installed = lstatSync(path, { throwIfNoEntry: false });
  if (!installed) return false;
  const matches = directory
    ? installed.isDirectory()
    : installed.isFile() && readFileSync(join(source, relative)).equals(readFileSync(path));
  if (!matches) {
    throw new Error(`installed lane release differs from the archive at ${path} (move ${releaseDir} aside and retry)`);
  }
  return true;
}

function missingReleaseEntries(source, releaseDir, entries) {
  if (!lstatSync(releaseDir).isDirectory()) {
    throw new Error(`installed lane release is not a directory at ${releaseDir}`);
  }
  const expected = new Set(entries.map((entry) => entry.relative));
  return entries.filter((entry) => {
    if (!matchesReleaseEntry(source, releaseDir, entry)) return true;
    if (entry.directory) {
      for (const name of readdirSync(join(releaseDir, entry.relative))) {
        const relative = join(entry.relative, name);
        if (!expected.has(relative)) {
          const path = join(releaseDir, relative);
          throw new Error(`unexpected installed lane release entry at ${path} (move ${releaseDir} aside and retry)`);
        }
      }
    }
    return false;
  });
}

function publishRelease(source, releaseDir, entries) {
  const dataDir = dirname(releaseDir);
  mkdirSync(dataDir, { recursive: true });
  const existing = lstatSync(releaseDir, { throwIfNoEntry: false });
  let missing = existing ? missingReleaseEntries(source, releaseDir, entries) : undefined;
  if (missing?.length === 0) return;

  const stage = mkdtempSync(join(dataDir, ".install-"));
  try {
    cpSync(source, stage, { recursive: true });
    if (!existing) {
      try {
        renameSync(stage, releaseDir);
        return;
      } catch (error) {
        if (!lstatSync(releaseDir, { throwIfNoEntry: false })) throw error;
      }
      missing = missingReleaseEntries(stage, releaseDir, entries);
    }
    for (const entry of missing) {
      const path = join(releaseDir, entry.relative);
      try {
        if (entry.directory) mkdirSync(path);
        else linkSync(join(stage, entry.relative), path);
      } catch (error) {
        if (error.code !== "EEXIST" || !matchesReleaseEntry(stage, releaseDir, entry)) throw error;
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function launcherSource(entry) {
  if (windows) {
    // Keep the batch file ASCII so the path survives the active CMD code page.
    const encoded = Buffer.from(entry, "utf8").toString("base64");
    return [
      launcherHeader,
      launcherMarker,
      "setlocal DisableDelayedExpansion",
      'for %%I in (node.exe) do set "lane_node=%%~$PATH:I"',
      "if not defined lane_node (",
      "  echo lane: node not found on PATH 1>&2",
      "  exit /b 127",
      ")",
      `"%lane_node%" -e "process.argv.splice(1,0,Buffer.from('${encoded}','base64').toString());import(require('node:url').pathToFileURL(process.argv[1]))" -- %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
  }

  const quoted = entry.replaceAll("'", "'\\''");
  return [
    launcherHeader,
    launcherMarker,
    "if ! command -v node >/dev/null 2>&1; then",
    "  printf '%s\\n' 'lane: node not found on PATH' >&2",
    "  exit 127",
    "fi",
    `exec node '${quoted}' "$@"`,
    "",
  ].join("\n");
}

function checkLauncher(launcher, force) {
  const current = lstatSync(launcher, { throwIfNoEntry: false });
  if (!current) return;
  const content = current.isFile() ? readFileSync(launcher, "utf8") : "";
  const [header, marker] = content.split(/\r?\n/, 2);
  if (
    current.isDirectory() ||
    (!force && (header !== launcherHeader || marker !== launcherMarker))
  ) {
    const hint = current.isDirectory() ? "" : ` (use ${windows ? "-Force" : "--force"} to replace it)`;
    throw new Error(`refusing to overwrite ${launcher}${hint}`);
  }
  return { content, executable: windows || Boolean(current.mode & 0o100) };
}

function publishLauncher(binDir, launcher, content, force) {
  const current = checkLauncher(launcher, force);
  if (current?.content === content && current.executable) return;

  mkdirSync(binDir, { recursive: true });
  const stage = mkdtempSync(join(binDir, ".lane-install-"));
  try {
    const file = join(stage, "launcher");
    writeFileSync(file, content, { mode: 0o755 });
    if (!current) {
      try {
        linkSync(file, launcher);
        return;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    checkLauncher(launcher, force);
    renameSync(file, launcher);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const [source, ...args] = process.argv.slice(2);
  const force = args.includes("--force");
  const version = releaseVersion(source);
  const tag = args.find((arg) => arg && !["--force", "--rex", "--no-rex", "--prompt-hooks"].includes(arg)) ?? version;
  if (!tagPattern.test(tag)) throw new Error("expected a release tag such as v0.1.0");
  if (tag !== version) throw new Error(`tag ${tag} does not match archive version ${version}`);
  const entries = [{ relative: "package.json", directory: false }, ...runtimeEntries(source, "scripts")];

  const home = windows ? process.env.USERPROFILE || homedir() : homedir();
  if (!isAbsolute(home)) throw new Error("could not determine the home directory");
  const dataHome = windows
    ? process.env.LOCALAPPDATA || join(home, "AppData", "Local")
    : process.env.XDG_DATA_HOME || join(home, ".local", "share");
  if (!isAbsolute(dataHome)) throw new Error("the data directory must be an absolute path");

  const releaseDir = join(dataHome, "lane", tag);
  const binDir = join(home, ".local", "bin");
  const launcher = join(binDir, windows ? "lane.cmd" : "lane");
  checkLauncher(launcher, force);
  publishRelease(source, releaseDir, entries);
  publishLauncher(binDir, launcher, launcherSource(join(releaseDir, "scripts", "lane.mjs")), force);
  const { installIntegrations } = await import("./lib/install-integrations.mjs");
  await installIntegrations(home, join(releaseDir, "scripts"), args);
  process.stdout.write(`Installed lane ${version.slice(1)} at ${launcher}\n`);
} catch (error) {
  process.stderr.write(`lane: ${error.message}\n`);
  process.exitCode = 1;
}
