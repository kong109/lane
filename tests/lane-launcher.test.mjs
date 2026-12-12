import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const laneEntry = join(root, "scripts", "lane.mjs");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const windows = process.platform === "win32";
const launcherName = windows ? "lane.cmd" : "lane";
const commandOptions = { encoding: "utf8", timeout: 10_000 };
const tempDirs = [];
const probeEntry = `
  import { readFileSync } from "node:fs";
  if (process.argv[2] === "--exit") {
    process.exitCode = Number(process.argv[3]);
  } else {
    process.stdout.write(JSON.stringify({
      argv: process.argv.slice(2),
      stdin: readFileSync(0, "utf8"),
    }));
  }
`;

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
    writeFileSync(join(scripts, "lane.mjs"), probeEntry);
  }
  const setVersion = (version) =>
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "lane", version }));
  setVersion(version);
  const init = join(home, "rex", "init.lua");
  const env = { ...process.env, REX_CONFIG: init, HOME: home, XDG_DATA_HOME: data, USERPROFILE: home, LOCALAPPDATA: data };
  const install = (...args) => spawnSync("node", [
    join(root, "scripts", "install-release.mjs"), source, ...args,
  ], { ...commandOptions, env });
  return { data, launcher, setVersion, install, init };
}

test("the repository launchers identify themselves on the second line", () => {
  const sh = readFileSync(join(root, "bin", "lane"), "utf8");
  const cmd = readFileSync(join(root, "bin", "lane.cmd"), "utf8");
  expect(sh.split("\n").slice(0, 2)).toEqual(["#!/bin/sh", "# pstack-lane-launcher"]);
  expect(cmd.split(/\r?\n/).slice(0, 2)).toEqual(["@echo off", "rem pstack-lane-launcher"]);
});

test.skipIf(windows)("bin/lane is executable on disk and in Git", () => {
  expect(statSync(join(root, "bin", "lane")).mode & 0o111).toBe(0o111);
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

test.skipIf(windows)("bin/lane finds its entry through launcher and directory symlinks", () => {
  const dir = makeTempDir();
  const link = join(dir, "lane");
  const linkedBin = join(dir, "linked bin");
  symlinkSync(relative(dir, join(root, "bin", "lane")), join(dir, "redirect"));
  symlinkSync("redirect", link);
  symlinkSync(join(root, "bin"), linkedBin, "dir");

  for (const launcher of [link, join(linkedBin, "lane")]) {
    const result = runLauncher(launcher, ["--version"], { cwd: dir });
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

function expectPassthrough(launcher) {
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
  const result = runLauncher(launcher, args, { input: stdin });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ argv: args, stdin });
  expect(runLauncher(launcher, ["--exit", "42"]).status).toBe(42);
}

test("the repository launcher forwards arguments and stdin and preserves the exit code", () => {
  const dir = makeTempDir();
  const bin = join(dir, "bin");
  const scripts = join(dir, "scripts");
  const launcher = join(bin, launcherName);
  mkdirSync(bin);
  mkdirSync(scripts);
  cpSync(join(root, "bin", launcherName), launcher);
  writeFileSync(join(scripts, "lane.mjs"), probeEntry);
  expectPassthrough(launcher);
}, 15_000);

test("the installed launcher forwards arguments and stdin and preserves the exit code", () => {
  const fixture = installFixture();
  expect(fixture.install().status).toBe(0);
  expectPassthrough(fixture.launcher);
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
  if (windows) {
    expect(contents.split("\r\n").slice(0, 2)).toEqual(["@echo off", "rem pstack-lane-launcher"]);
    expect(contents.replaceAll("\r\n", "")).not.toContain("\n");
  } else {
    expect(contents.split("\n").slice(0, 2)).toEqual(["#!/bin/sh", "# pstack-lane-launcher"]);
    expect(contents).not.toContain("\r\n");
    expect(statSync(fixture.launcher).mode & 0o777).toBe(0o755);
  }
  const before = statSync(fixture.launcher).mtimeMs;
  expect(fixture.install().status).toBe(0);
  expect(readFileSync(fixture.launcher, "utf8")).toBe(contents);
  expect(statSync(fixture.launcher).mtimeMs).toBe(before);
}, 15_000);

test.skipIf(windows)("the installer restores a managed launcher that lost its owner execute bit", () => {
  const fixture = installFixture();
  expect(fixture.install().status).toBe(0);
  const contents = readFileSync(fixture.launcher, "utf8");
  for (const mode of [0o644, 0o655]) {
    chmodSync(fixture.launcher, mode);
    expect(fixture.install().status).toBe(0);
    expect(readFileSync(fixture.launcher, "utf8")).toBe(contents);
    expect(statSync(fixture.launcher).mode & 0o777).toBe(0o755);
    expect(runLauncher(fixture.launcher, ["--exit", "42"]).status).toBe(42);
  }
}, 15_000);

test("the installer preserves unmarked launchers and markers outside the header until forced", () => {
  const fixture = installFixture();
  mkdirSync(dirname(fixture.launcher), { recursive: true });
  const custom = windows ? "@echo off\r\nexit /b 97\r\n" : "#!/bin/sh\nexit 97\n";
  const marker = windows ? "rem pstack-lane-launcher\r\n" : "# pstack-lane-launcher\n";
  for (const previous of [custom, custom + marker]) {
    writeFileSync(fixture.launcher, previous);
    const refused = fixture.install();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("refusing to overwrite");
    expect(readFileSync(fixture.launcher, "utf8")).toBe(previous);
  }
  expect(fixture.install("--force").status).toBe(0);
  expect(runLauncher(fixture.launcher, ["--exit", "42"]).status).toBe(42);
}, 15_000);

test("the installer refuses to follow a launcher symlink even to a managed file", () => {
  const fixture = installFixture();
  expect(fixture.install().status).toBe(0);
  const target = join(dirname(fixture.launcher), "target");
  const contents = readFileSync(fixture.launcher, "utf8");
  cpSync(fixture.launcher, target);
  rmSync(fixture.launcher);
  symlinkSync("target", fixture.launcher, "file");

  const refused = fixture.install();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("refusing to overwrite");
  expect(lstatSync(fixture.launcher).isSymbolicLink()).toBe(true);
  expect(readlinkSync(fixture.launcher)).toBe("target");
  expect(readFileSync(target, "utf8")).toBe(contents);
});

test("reinstalling restores missing runtime modules before reporting success", () => {
  const fixture = installFixture({ real: true });
  const scripts = join(fixture.data, "lane", `v${version}`, "scripts");
  const cli = join(scripts, "lib", "cli.mjs");
  const cliContents = readFileSync(join(root, "scripts", "lib", "cli.mjs"), "utf8");
  expect(fixture.install().status).toBe(0);
  rmSync(cli);
  const broken = runLauncher(fixture.launcher, ["--version"]);
  expect(broken.status).toBe(1);
  expect(broken.stderr).toContain("ERR_MODULE_NOT_FOUND");
  expect(fixture.install().status).toBe(0);
  const repaired = runLauncher(fixture.launcher, ["--version"]);
  expect(repaired.status).toBe(0);
  expect(repaired.stderr).toBe("");
  expect(repaired.stdout).toBe(`lane ${version} (${join(scripts, "lane.mjs")})\n`);
  expect(readFileSync(cli, "utf8")).toBe(cliContents);
}, 15_000);

test("the installer preserves conflicting files and leaves missing files alone on refusal", () => {
  const fixture = installFixture();
  expect(fixture.install().status).toBe(0);
  const release = join(fixture.data, "lane", `v${version}`);
  const api = join(release, "scripts", "api.mjs");
  const entry = join(release, "scripts", "lane.mjs");
  const conflict = "a modified file\n";
  writeFileSync(api, conflict);
  rmSync(entry);
  const refused = fixture.install();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("installed lane release differs from the archive");
  expect(readFileSync(api, "utf8")).toBe(conflict);
  expect(existsSync(entry)).toBe(false);
});

test("the installer refuses an extra command module without altering it", () => {
  const fixture = installFixture({ real: true });
  expect(fixture.install().status).toBe(0);
  const extra = join(fixture.data, "lane", `v${version}`, "scripts", "lib", "commands", "stale.mjs");
  const contents = "invalid JavaScript\n";
  writeFileSync(extra, contents);
  expect(runLauncher(fixture.launcher, ["--help"]).status).toBe(1);
  const refused = fixture.install();
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("unexpected installed lane release entry");
  expect(refused.stderr).toContain(extra);
  expect(readFileSync(extra, "utf8")).toBe(contents);
});

test("the installer rejects a requested tag that disagrees with the archive version", () => {
  const fixture = installFixture();
  const rejected = fixture.install("v9.9.9");
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain(`tag v9.9.9 does not match archive version v${version}`);
  expect(existsSync(join(fixture.data, "lane", "v9.9.9"))).toBe(false);
  expect(existsSync(fixture.launcher)).toBe(false);
});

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

test("Lane installs one Rex action, leaving the shortcut editable across updates", () => {
  const { install, init } = installFixture({ real: true });
  const lua = join(dirname(init), "lane-dashboard.lua");
  mkdirSync(dirname(init));
  const before = 'require("keymaps")';
  writeFileSync(init, before);
  expect(install("--no-rex").status).toBe(0);
  expect(existsSync(lua)).toBe(false);
  expect(install().status).toBe(0);
  const config = readFileSync(init, "utf8");
  expect(config).toBe(before + '\nrequire("lane-dashboard")\nrex.bind("shift+cmd+k", "lane_dashboard")\n');
  expect(readFileSync(lua, "utf8")).toContain('name = "lane_dashboard"');
  const edited = config.replace("shift+cmd+k", "ctrl+shift+l");
  writeFileSync(init, edited);
  expect(install().status).toBe(0);
  expect(readFileSync(init, "utf8")).toBe(edited);
  writeFileSync(lua, "-- custom");
  expect(install("--rex").status).toBe(0);
  expect(readFileSync(lua, "utf8")).toBe("-- custom");
});

test("an existing Rex shortcut stays assigned to its action", () => {
  const { install, init } = installFixture({ real: true });
  mkdirSync(dirname(init));
  const existing = 'rex.bind("cmd+shift+k", "custom")\r\n';
  writeFileSync(init, existing);
  expect(install().status).toBe(0);
  expect(readFileSync(init, "utf8")).toBe(existing + 'require("lane-dashboard")\r\n');
});

test("reinstall fills in the missing Rex module and binding beside an existing require", () => {
  const { install, init } = installFixture({ real: true });
  mkdirSync(dirname(init));
  writeFileSync(init, 'require("lane-dashboard")\n');
  expect(install("--rex").status).toBe(0);
  expect(readFileSync(init, "utf8")).toBe('require("lane-dashboard")\nrex.bind("shift+cmd+k", "lane_dashboard")\n');
});
