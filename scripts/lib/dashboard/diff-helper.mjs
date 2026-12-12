/**
 * The program the diff view runs on a worktree's host. `Io.exec` has no stdin and decodes stdout
 * as UTF-8, so every git call that needs stdin (`git apply`, `delta`) or returns raw patch bytes
 * goes through this one program: the request arrives as base64 JSON in argv and the reply leaves
 * as JSON whose byte payloads are base64.
 *
 * `helper` is sent as source text and runs under `node -e`, so it must stay self-contained
 * CommonJS: no imports and no references to anything outside its own body.
 */
function helper() {
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");

  const MAX_OUTPUT = 64 * 1024 * 1024;
  const MAX_UNTRACKED_FILES = 500;
  const MAX_UNTRACKED_BYTES = 8 * 1024 * 1024;
  const MAX_STAGEABLE_UNTRACKED = 1024 * 1024;
  const MAX_DELTA_BYTES = 4 * 1024 * 1024;
  const MAX_DELTA_FILES = 300;
  const GIT = ["-c", "core.quotePath=false", "-c", "color.ui=never"];
  const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
  const STASH_PREFIX = "lane-diff-";

  /** @param {string} cwd @param {string[]} args @param {Buffer} [input] */
  function git(cwd, args, input) {
    const res = spawnSync("git", [...GIT, ...args], { cwd, input, maxBuffer: MAX_OUTPUT, windowsHide: true });
    if (res.error) {
      const tooLarge = /** @type {NodeJS.ErrnoException} */ (res.error).code === "ENOBUFS";
      throw new Error(tooLarge ? "diff is too large to display" : `cannot run git: ${res.error.message}`);
    }
    return res;
  }

  /** @param {ReturnType<typeof git>} res @param {number[]} [allowed] */
  function must(res, allowed = [0]) {
    if (!allowed.includes(/** @type {number} */ (res.status))) {
      throw new Error(res.stderr.toString("utf8").trim() || `git exited with ${res.status}`);
    }
    return res.stdout;
  }

  /** @param {string} cwd @param {string} ref */
  function isCommit(cwd, ref) {
    return !ref.startsWith("-") && git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;
  }

  /** @param {string} cwd @param {string | null} base */
  function reviewBase(cwd, base) {
    const candidates = [];
    if (base) {
      candidates.push(base, `origin/${base}`);
    } else {
      const head = git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
      if (head.status === 0) candidates.push(head.stdout.toString("utf8").trim());
      candidates.push("main", "master", "origin/main", "origin/master");
    }
    const found = candidates.find(ref => ref && isCommit(cwd, ref));
    if (!found) throw new Error(base ? `base branch "${base}" not found` : "no base branch found");
    return found;
  }

  /**
   * Untracked files as new-file patches. `git diff` never lists them, and the patch form lets
   * `git apply --cached` stage them like any other hunk.
   * @param {string} cwd
   * @param {boolean} stageable
   */
  function untracked(cwd, stageable) {
    const names = must(git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]))
      .toString("utf8").split("\0").filter(name => name && !name.endsWith("/"));
    const chunks = [];
    let bytes = 0;
    let skipped = 0;
    for (const [index, name] of names.entries()) {
      let stat;
      try {
        stat = fs.lstatSync(path.join(cwd, name));
      } catch {
        continue;
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) continue;
      const over = index >= MAX_UNTRACKED_FILES || bytes > MAX_UNTRACKED_BYTES
        || (stageable && stat.size > MAX_STAGEABLE_UNTRACKED);
      if (over) {
        skipped += 1;
        continue;
      }
      const args = [...DIFF, ...(stageable ? ["--binary"] : []), "--no-index", "--", "/dev/null", name];
      const chunk = must(git(cwd, args), [0, 1]);
      bytes += chunk.length;
      chunks.push(chunk);
    }
    return { chunks, skipped };
  }

  /**
   * Windows starts only `.exe` files directly, so there delta runs through the shell, which also
   * finds a `.cmd` or `.bat` shim on PATH. The command line is fixed text.
   * @param {Buffer} input
   * @returns {Buffer | null}
   */
  function delta(input) {
    const options = { input, maxBuffer: MAX_OUTPUT, windowsHide: true };
    const res = process.platform === "win32"
      ? spawnSync("delta --paging=never", { ...options, shell: true })
      : spawnSync("delta", ["--paging=never"], options);
    return res.error || res.status !== 0 ? null : res.stdout;
  }

  /** One rendering per file so the caller knows exactly where each file starts. */
  function deltaPerFile(/** @type {Buffer} */ raw) {
    if (raw.length === 0 || raw.length > MAX_DELTA_BYTES) return null;
    const text = raw.toString("latin1");
    const starts = [0];
    const boundary = /\ndiff --(?:git|cc|combined) /g;
    for (let match = boundary.exec(text); match; match = boundary.exec(text)) starts.push(match.index + 1);
    if (starts.length > MAX_DELTA_FILES) return null;
    const out = [];
    for (const [index, start] of starts.entries()) {
      const rendered = delta(Buffer.from(text.slice(start, starts[index + 1]), "latin1"));
      if (!rendered) return null;
      out.push(rendered.toString("base64"));
    }
    return out;
  }

  /** @param {{ cwd: string, mode: "wip" | "review" | "patch", base: string | null, delta: boolean }} request */
  function diff(request) {
    const top = must(git(request.cwd, ["rev-parse", "--show-toplevel"])).toString("utf8").replace(/\r?\n$/, "");
    const chunks = [];
    let skipped = 0;
    if (request.mode === "review") {
      chunks.push(must(git(top, [...DIFF, `${reviewBase(top, request.base)}...HEAD`, "--"])));
    } else {
      const patch = request.mode === "patch";
      if (patch) {
        chunks.push(must(git(top, [...DIFF, "--binary", "--no-renames", "--"])));
      } else {
        const head = isCommit(top, "HEAD")
          ? "HEAD"
          : must(git(top, ["hash-object", "-t", "tree", "--stdin"], Buffer.alloc(0))).toString("utf8").trim();
        chunks.push(must(git(top, [...DIFF, head, "--"])));
      }
      const extra = untracked(top, patch);
      chunks.push(...extra.chunks);
      skipped = extra.skipped;
    }
    const raw = Buffer.concat(chunks);
    const hasDelta = request.delta && delta(Buffer.alloc(0)) !== null;
    return {
      top,
      raw: raw.toString("base64"),
      skipped,
      hasDelta,
      delta: hasDelta && request.mode !== "patch" ? deltaPerFile(raw) : null,
    };
  }

  /** A stash file is only ever one this program made: `<tmp>/lane-diff-XXXXXX/patch`. */
  function stashFile(/** @type {string} */ file) {
    const dir = path.dirname(file);
    const ours = path.basename(file) === "patch" && path.basename(dir).startsWith(STASH_PREFIX)
      && path.dirname(dir) === path.resolve(os.tmpdir());
    if (!ours) throw new Error("not a diff stash file");
    return file;
  }

  /** Collects a patch too large for one argv across several calls. */
  function stash(/** @type {{ file?: string, data: string }} */ request) {
    const file = request.file
      ? stashFile(request.file)
      : path.join(fs.mkdtempSync(path.join(os.tmpdir(), STASH_PREFIX)), "patch");
    fs.appendFileSync(file, Buffer.from(request.data, "base64"));
    return { file };
  }

  /** @param {{ cwd: string, patch?: string, file?: string, reverse: boolean }} request */
  function apply(request) {
    let input;
    if (request.file) {
      const file = stashFile(request.file);
      input = fs.readFileSync(file);
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    } else {
      input = Buffer.from(request.patch ?? "", "base64");
    }
    const args = ["apply", "--cached", "--whitespace=nowarn", ...(request.reverse ? ["--reverse"] : []), "-"];
    must(git(request.cwd, args, input));
    return {};
  }

  /** @param {{ patches: string[] }} request */
  function render(request) {
    return {
      delta: request.patches.map(patch => delta(Buffer.from(patch, "base64"))?.toString("base64") ?? null),
    };
  }

  const ops = { diff, apply, stash, render };
  let reply;
  try {
    const request = JSON.parse(Buffer.from(process.argv.slice(1).join(""), "base64").toString("utf8"));
    if (!Object.hasOwn(ops, request.op)) throw new Error(`unknown diff operation "${request.op}"`);
    reply = ops[/** @type {keyof typeof ops} */ (request.op)](request);
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  process.stdout.write(JSON.stringify(reply));
}

/**
 * The `node -e` argument. The body travels as base64 so the argument has no newlines or shell
 * metacharacters beyond the ones lane's other remote scripts already use.
 */
export const HELPER_SCRIPT =
  `eval(Buffer.from("${Buffer.from(`(${helper.toString()})()`, "utf8").toString("base64")}","base64").toString())`;
