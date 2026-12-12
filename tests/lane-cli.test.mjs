import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCommands, main, parseArgs } from "../scripts/lib/cli.mjs";

const remote = { long: "remote", short: "r", value: "REMOTE", optionalValue: "space", summary: "Select a remote" };
const verbose = { long: "verbose", short: "v", summary: "Show details" };
const add = {
  name: "add", aliases: [], summary: "Add a lane", flags: [remote, verbose],
  positionals: [{ name: "branch", required: true }],
};

const base = { long: "base", value: "BASE", summary: "Select a base" };

test.each([
  ["--remote <host> feat", { remote: "<host>" }],
  ["feat --remote", { remote: true }],
  ["--remote=<host> feat", { remote: "<host>" }],
  ["--remote --base x feat", { remote: true, base: "x" }],
])("add %s", (args, flags) => {
  const parsed = parseArgs({ ...add, flags: [remote, base] }, args.split(" "));
  expect(parsed.flags).toEqual(flags);
  expect(parsed.positionals.branch).toBe("feat");
});

test("add --remote - leaves the lone dash positional", () => {
  const parsed = parseArgs(add, ["--remote", "-"]);
  expect(parsed.flags.remote).toBe(true);
  expect(parsed.positionals.branch).toBe("-");
});

test.each([
  [["--remote=", "feat"], "", false],
  [["--remote", "--verbose", "feat"], true, true],
  [["--remote", "--", "feat"], true, false],
  [["-r=<host>", "feat"], "<host>", false],
  [["-vr", "<host>", "feat"], "<host>", true],
  [["-rv", "feat"], true, true],
  [["feat", "-r"], true, false],
])("parseArgs handles optional remote in %j", (argv, value, verbose) => {
  const parsed = parseArgs(add, argv);
  expect(parsed.flags).toEqual({ remote: value, verbose });
  expect(parsed.positionals).toEqual({ branch: "feat" });
});

test("space mode consumes the next word even when a positional is required", () => {
  expect(() => parseArgs(add, ["--remote", "feat"])).toThrow("missing required argument <branch>");
});

test.each(["--remote", "-r"])("inline-only %s leaves the following positional in place", (flag) => {
  const command = { ...add, flags: [{ ...remote, optionalValue: true }] };
  const parsed = parseArgs(command, [flag, "feat"]);
  expect(parsed.flags.remote).toBe(true);
  expect(parsed.positionals.branch).toBe("feat");
});

async function withCommand(flags, check) {
  const dir = await mkdtemp(join(tmpdir(), "lane-cli-"));
  try {
    const definition = JSON.stringify({ ...add, flags });
    await writeFile(join(dir, "add.mjs"), `export const command = { ...${definition}, async run() { return 0; } };`);
    await check(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test.each([[true, undefined], [true, ""], ["space", undefined], ["space", ""]])(
  "loadCommands rejects optionalValue %p with value %p", async (optionalValue, value) => {
    await withCommand([{ ...remote, optionalValue, value }], async (dir) => {
      await expect(loadCommands(dir)).rejects.toThrow(/flag "remote".*requires a non-empty value/);
    });
  },
);

test("loadCommands rejects an unknown optional value mode", async () => {
  await withCommand([{ ...remote, optionalValue: "spaces" }], async (dir) => {
    await expect(loadCommands(dir)).rejects.toThrow(/invalid optionalValue for flag "remote"/);
  });
});

test("add help shows the optional space-separated remote", async () => {
  await withCommand([remote], async (commandsDir) => {
    let output = "";
    const stdout = { write(chunk) { output += chunk; } };
    expect(await main(["add", "--help"], { stdout }, { commandsDir })).toBe(0);
    expect(output).toContain("--remote [<REMOTE>]");
  });
});

test("--api-path prints the absolute path to the versioned JavaScript API", () => {
  const cli = fileURLToPath(new URL("../scripts/lane.mjs", import.meta.url));
  const api = fileURLToPath(new URL("../scripts/api.mjs", import.meta.url));
  const result = spawnSync("node", [cli, "--api-path"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(`${api}\n`);

  const imported = spawnSync("node", ["--input-type=module", "-e", `
    import { pathToFileURL } from "node:url";
    const api = await import(pathToFileURL(process.argv[1]));
    const exports = Object.fromEntries(Object.keys(api).map(name => [name, typeof api[name]]));
    process.stdout.write(JSON.stringify({ exports, version: api.apiVersion }));
  `, result.stdout.trimEnd()], { encoding: "utf8" });
  expect(imported.status).toBe(0);
  expect(imported.stderr).toBe("");
  expect(JSON.parse(imported.stdout)).toEqual({
    version: 1,
    exports: {
      apiVersion: "number",
      classifyPaneCommand: "function",
      decodeRef: "function",
      defaultContext: "function",
      detectMux: "function",
      findLane: "function",
      findTarget: "function",
      loadDriver: "function",
      main: "function",
      resolveAgent: "function",
      resolvePaneConfiguration: "function",
      selectDriver: "function",
    },
  });
});

test("the README command list matches lane --help", () => {
  const generator = fileURLToPath(new URL("../tools/update-readme-commands.mjs", import.meta.url));
  const result = spawnSync("node", [generator, "--check"], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
