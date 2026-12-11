import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeExecutableFixture(dir, name, source) {
  if (process.platform === "win32") {
    const entry = join(dir, `${name}.mjs`);
    const executable = join(dir, `${name}.exe`);
    await writeFile(entry, source);
    const build = await Bun.build({
      entrypoints: [entry],
      compile: { outfile: executable },
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    return executable;
  }

  const executable = join(dir, name);
  await writeFile(executable, `#!${process.execPath}\n${source}`);
  await chmod(executable, 0o755);
  return executable;
}
