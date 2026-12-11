import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const laneEntry = join(root, "scripts", "lane.mjs");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const windows = process.platform === "win32";
const launcherName = windows ? "lane.cmd" : "lane";
const commandOptions = { encoding: "utf8", timeout: 10_000 };
const tempDirs = [];

function makeTempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane launcher 'test'-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function runLauncher(launcher, args, options = {}) {
  if (windows) {
    const env = { ...process.env, ...options.env, LANE_TEST_LITERAL_PERCENT: "%PATH%" };
    const quotedArgs = args.map((arg) => {
      const escaped = arg === "%PATH%" ? "%LANE_TEST_LITERAL_PERCENT%" : arg.replaceAll('"', '\\"');
      return `"${escaped}"`;
    });
    const command = `""${launcher}" ${quotedArgs.join(" ")}"`;
    return spawnSync("cmd.exe", ["/d", "/v:off", "/s", "/c", command], {
      ...commandOptions, ...options, env, windowsVerbatimArguments: true,
    });
  }
  return spawnSync(launcher, args, { ...commandOptions, ...options });
}

function installFixture({ real = false } = {}) {
  const home = makeTempDir();
  const data = join(home, "data");
  const launcher = join(home, ".local", "bin", launcherName);
  const source = join(home, "source");
  const scripts = join(source, "scripts");
  mkdirSync(scripts, { recursive: true });
  if (real) {
    cpSync(join(root, "scripts"), scripts, { recursive: true });
  } else {
    writeFileSync(join(scripts, "api.mjs"), "export const apiVersion = 1;\n");
    writeFileSync(join(scripts, "lane.mjs"), `
      import { readFileSync } from "node:fs";
      if (process.argv[2] === "--exit") {
        process.exitCode = Number(process.argv[3]);
      } else {
        process.stdout.write(JSON.stringify({
          argv: process.argv.slice(2),
          stdin: readFileSync(0, "utf8"),
        }));
      }
    `);
  }
  const setVersion = (version) =>
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "lane", version }));
  setVersion(version);
  const env = { ...process.env, HOME: home, XDG_DATA_HOME: data, USERPROFILE: home, LOCALAPPDATA: data };
  const install = (...args) => spawnSync("node", [
    join(root, "scripts", "install-release.mjs"), source, ...args,
  ], { ...commandOptions, env });
  return { data, launcher, setVersion, install };
}

test.skipIf(windows)("bin/lane is executable on disk and in Git", () => {
  expect(statSync(join(root, "bin", "lane")).mode & 0o111).toBeGreaterThan(0);
  const gitMode = spawnSync("git", ["-C", root, "ls-files", "-s", "bin/lane"], commandOptions);
  expect(gitMode.status).toBe(0);
  expect(gitMode.stdout).toMatch(/^100755 /);
});

test("the repository launcher prints the manifest version and entry path", () => {
  for (const arg of ["--version", "-V"]) {
    const result = runLauncher(join(root, "bin", launcherName), [arg]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`lane ${version} (${laneEntry})\n`);
  }
});

test("the installed launcher stays pinned to the selected release", () => {
  const fixture = installFixture({ real: true });
  expect(fixture.install().status).toBe(0);
  const first = join(fixture.data, "lane", `v${version}`, "scripts", "lane.mjs");
  expect(runLauncher(fixture.launcher, ["--version"]).stdout).toBe(`lane ${version} (${first})\n`);

  fixture.setVersion("9.9.9");
  expect(fixture.install("v9.9.9").status).toBe(0);
  const newer = join(fixture.data, "lane", "v9.9.9", "scripts", "lane.mjs");
  for (const arg of ["--version", "-V"]) {
    const result = runLauncher(fixture.launcher, [arg]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`lane 9.9.9 (${newer})\n`);
  }
  expect(readFileSync(first, "utf8")).toBe(readFileSync(laneEntry, "utf8"));
}, 15_000);

test("forwards arguments and piped stdin and returns the Node exit code", () => {
  const fixture = installFixture();
  expect(fixture.install().status).toBe(0);
  const args = [
    "hello world",
    "single'quote",
    'double"quote',
    "--",
    "--version",
    "-e",
    "$HOME",
    "%PATH%",
    "",
  ];
  const stdin = "piped line 1\npiped line 2\n";
  const result = runLauncher(fixture.launcher, args, { input: stdin });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ argv: args, stdin });
  expect(runLauncher(fixture.launcher, ["--exit", "42"]).status).toBe(42);
}, 15_000);

test("the installer replaces a legacy launcher and leaves a matching rerun unchanged", () => {
  const fixture = installFixture();
  mkdirSync(dirname(fixture.launcher), { recursive: true });
  const previous = windows
    ? "@echo off\r\nrem pstack-lane-launcher\r\nexit /b 97\r\n"
    : "#!/bin/sh\n# pstack-lane-launcher\nexit 97\n";
  writeFileSync(fixture.launcher, previous);
  expect(fixture.install().status).toBe(0);
  expect(runLauncher(fixture.launcher, ["--exit", "42"]).status).toBe(42);
  const contents = readFileSync(fixture.launcher, "utf8");
  if (windows) expect(contents.split("\r\n").length).toBeGreaterThan(3);
  else expect(statSync(fixture.launcher).mode & 0o100).toBeGreaterThan(0);
  const before = statSync(fixture.launcher).mtimeMs;
  expect(fixture.install().status).toBe(0);
  expect(readFileSync(fixture.launcher, "utf8")).toBe(contents);
  expect(statSync(fixture.launcher).mtimeMs).toBe(before);
}, 15_000);

test("the installer preserves another launcher until forced", () => {
  const fixture = installFixture();
  mkdirSync(dirname(fixture.launcher), { recursive: true });
  const previous = "custom launcher\npstack-lane-launcher\n";
  writeFileSync(fixture.launcher, previous);

  const refused = fixture.install();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("refusing to overwrite");
  expect(readFileSync(fixture.launcher, "utf8")).toBe(previous);
  expect(fixture.install("--force").status).toBe(0);
  expect(runLauncher(fixture.launcher, ["--exit", "42"]).status).toBe(42);
}, 15_000);

test.skipIf(windows)("the launcher and installer explain a missing Node in one line", () => {
  const home = makeTempDir();
  const options = { ...commandOptions, env: { HOME: home, PATH: home } };
  const launcher = spawnSync("/bin/sh", [join(root, "bin", "lane"), "--version"], options);
  expect(launcher.status).toBe(127);
  expect(launcher.stderr).toBe("lane: node not found on PATH\n");

  const installer = spawnSync("/bin/sh", [join(root, "install.sh")], options);
  expect(installer.status).toBe(1);
  expect(installer.stderr).toBe("lane: Node.js 20.3.0 or later is required on PATH\n");
});

test("lane.mjs reports an error and exits non-zero when main never settles", () => {
  const laneEntryUrl = new URL("../scripts/lane.mjs", import.meta.url).href;
  const run = (body) => spawnSync("node", [
    "--input-type=module",
    "-e",
    `import { runLauncher } from ${JSON.stringify(laneEntryUrl)}; runLauncher([], {}, { run: ${body} });`,
  ], commandOptions);

  const unsettled = run("() => new Promise(() => {})");
  expect(unsettled.status).toBe(1);
  expect(unsettled.stderr).toMatch(/did not settle/i);

  const settled = run("async () => 0");
  expect(settled.status).toBe(0);
  expect(settled.stderr).toBe("");
});
