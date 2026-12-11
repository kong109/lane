import {
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const version = `v${manifest.version}`;
  if (
    manifest.name !== "lane" ||
    !tagPattern.test(version) ||
    !statSync(join(dir, "scripts", "lane.mjs")).isFile() ||
    !statSync(join(dir, "scripts", "api.mjs")).isFile()
  ) {
    throw new Error("invalid lane source archive");
  }
  return version;
}

function publishRelease(source, releaseDir, version) {
  const dataDir = dirname(releaseDir);
  mkdirSync(dataDir, { recursive: true });
  if (!lstatSync(releaseDir, { throwIfNoEntry: false })) {
    const stage = mkdtempSync(join(dataDir, ".install-"));
    try {
      cpSync(source, stage, { recursive: true });
      try {
        renameSync(stage, releaseDir);
      } catch (error) {
        if (!lstatSync(releaseDir, { throwIfNoEntry: false })) throw error;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  if (releaseVersion(releaseDir) !== version) {
    throw new Error(`a different lane release already exists at ${releaseDir}`);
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
  const tag = args.find((arg) => arg && arg !== "--force") ?? version;
  if (!tagPattern.test(tag)) throw new Error("expected a release tag such as v0.1.0");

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
  publishRelease(source, releaseDir, version);
  publishLauncher(binDir, launcher, launcherSource(join(releaseDir, "scripts", "lane.mjs")), force);
  process.stdout.write(`Installed lane ${version.slice(1)} at ${launcher}\n`);
} catch (error) {
  process.stderr.write(`lane: ${error.message}\n`);
  process.exitCode = 1;
}
