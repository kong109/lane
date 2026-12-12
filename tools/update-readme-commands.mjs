import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../scripts/lane.mjs", import.meta.url));
const help = execFileSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
const commands = help.match(/^Commands:\n([\s\S]+?)\n\nOptions:$/m)?.[1];
if (!commands) throw new Error("Could not find the command list in lane --help.");

const readme = new URL("../README.md", import.meta.url);
const current = readFileSync(readme, "utf8");
const section = /<!-- commands:start -->[\s\S]*?<!-- commands:end -->/;
if (!section.test(current)) throw new Error("Could not find the command list markers in README.md.");

const lineEnding = current.includes("\r\n") ? "\r\n" : "\n";
const generated = [
  "<!-- commands:start -->",
  "",
  "```text",
  commands.trimEnd(),
  "```",
  "",
  "<!-- commands:end -->",
].join("\n").replaceAll("\n", lineEnding);
const updated = current.replace(section, () => generated);
if (process.argv.includes("--check")) {
  if (current !== updated) {
    process.stderr.write("Run bun run docs:commands to update the README command list.\n");
    process.exitCode = 1;
  }
} else if (current !== updated) {
  writeFileSync(readme, updated);
}
