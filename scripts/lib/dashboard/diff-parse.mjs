/**
 * Pure patch handling for the diff view.
 *
 * Patch text is held as latin1 strings, one character per byte, so a hunk cut out of a diff and
 * sent back to `git apply` is byte-for-byte what git produced, whatever the file's encoding.
 * Only the `display*` functions decode it, and their output never goes back to git.
 */

/**
 * @typedef {object} PatchFile
 * @property {string} path latin1 bytes of the path, without the `a/` or `b/` prefix
 * @property {number} start index of the file's first line in the whole diff
 * @property {string[]} header every line before the first hunk
 * @property {boolean} applicable false for combined (merge conflict) diffs
 * @property {Hunk[]} hunks
 */

/**
 * @typedef {object} Hunk
 * @property {PatchFile} file
 * @property {string[]} fileHeader the header lines this hunk needs to apply on its own
 * @property {boolean} whole true when the hunk is the file header alone: a mode change, a binary
 *   file, an empty file. It has no `@@` line.
 * @property {number} oldStart
 * @property {number} newStart
 * @property {string} section the text after the second `@@`
 * @property {string[]} lines body lines, each starting with ` `, `+`, `-` or `\`
 * @property {"pending" | "staged" | "skipped"} state
 * @property {string[] | null} [rendered] delta output, `null` when delta could not render it
 */

const FILE_START = /^diff --(git|cc|combined) /;
const HUNK_START = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
const ESCAPES = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const TAB_WIDTH = 8;

/**
 * Undoes git's C-style path quoting. Returns the text unchanged when it is not quoted.
 * @param {string} text
 * @returns {string}
 */
export function unquotePath(text) {
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text;
  return text.slice(1, -1).replace(/\\([0-7]{1,3}|.)/g, (_, code) =>
    /^[0-7]/.test(code) ? String.fromCharCode(Number.parseInt(code, 8) & 0xff) : ESCAPES[code] ?? code);
}

/** @param {string} text the part of a `---` or `+++` line after the marker */
function headerPath(text) {
  const name = text.startsWith('"') ? unquotePath(text) : text.replace(/\t$/, "");
  return name === "/dev/null" ? null : name.slice(2);
}

/** @param {string[]} header */
function filePath(header) {
  const find = (/** @type {string} */ prefix) => header.find(line => line.startsWith(prefix))?.slice(prefix.length);
  const added = find("+++ ");
  const removed = find("--- ");
  const named = (added !== undefined ? headerPath(added) : null) ?? (removed !== undefined ? headerPath(removed) : null);
  if (named !== null) return named;
  const renamed = find("rename to ");
  if (renamed !== undefined) return unquotePath(renamed);
  const first = header[0];
  if (!first.startsWith("diff --git ")) return unquotePath(first.replace(FILE_START, ""));
  const names = first.slice("diff --git ".length);
  if (names.startsWith('"')) {
    const end = /^"(?:[^"\\]|\\.)*"/.exec(names);
    return end ? unquotePath(end[0]).slice(2) : names;
  }
  // Without a rename both names are the same, so `a/P b/P` splits in the middle.
  return names.slice(2, 2 + (names.length - 5) / 2);
}

/** @param {string[]} lines @param {string} markers */
function count(lines, markers) {
  let total = 0;
  for (const line of lines) if (markers.includes(line[0])) total += 1;
  return total;
}

/**
 * @param {string} raw a whole diff as latin1
 * @returns {PatchFile[]}
 */
export function parseDiff(raw) {
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  /** @type {PatchFile[]} */
  const files = [];
  /** @type {PatchFile | null} */
  let file = null;
  /** @type {Hunk | null} */
  let hunk = null;
  for (const [index, line] of lines.entries()) {
    if (FILE_START.test(line)) {
      file = { path: "", start: index, header: [line], applicable: line.startsWith("diff --git "), hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const start = HUNK_START.exec(line);
    if (start) {
      hunk = {
        file, fileHeader: file.header, whole: false, oldStart: Number(start[1]), newStart: Number(start[2]),
        section: start[3], lines: [], state: "pending",
      };
      file.hunks.push(hunk);
    } else if (hunk) {
      hunk.lines.push(line);
    } else if (!line.startsWith("* Unmerged path ")) {
      file.header.push(line);
    }
  }
  for (const parsed of files) parsed.path = filePath(parsed.header);
  return files;
}

/**
 * Every separately stageable piece of a diff, in order. A mode change beside content hunks
 * becomes its own piece, as in `git add -p`, so staging one hunk does not stage the mode.
 * @param {PatchFile[]} files
 * @returns {Hunk[]}
 */
export function stageableHunks(files) {
  /** @type {Hunk[]} */
  const out = [];
  for (const file of files) {
    if (!file.applicable) continue;
    /** @type {(fileHeader: string[]) => Hunk} */
    const whole = fileHeader => ({
      file, fileHeader, whole: true, oldStart: 0, newStart: 0, section: "", lines: [], state: "pending",
    });
    if (file.hunks.length === 0) {
      out.push(whole(file.header));
      continue;
    }
    const isMode = (/** @type {string} */ line) => line.startsWith("old mode ") || line.startsWith("new mode ");
    const mode = file.header.filter(isMode);
    const fileHeader = mode.length > 0 ? file.header.filter(line => !isMode(line)) : file.header;
    if (mode.length > 0) out.push(whole([file.header[0], ...mode]));
    for (const hunk of file.hunks) out.push({ ...hunk, fileHeader });
  }
  return out;
}

/**
 * @param {Hunk} hunk
 * @returns {{ added: number, deleted: number }}
 */
export function hunkStats(hunk) {
  return { added: count(hunk.lines, "+"), deleted: count(hunk.lines, "-") };
}

/**
 * The `@@` line for a hunk applied on its own, `offset` lines further down the old file.
 * @param {Hunk} hunk
 * @param {number} [offset]
 */
function hunkHeader(hunk, offset = 0) {
  const oldCount = count(hunk.lines, " -");
  const newCount = count(hunk.lines, " +");
  const oldStart = hunk.oldStart + offset;
  // A zero count names the line before the change, so the two starts differ by one there.
  const newStart = oldStart + (oldCount === 0 ? 1 : 0) - (newCount === 0 ? 1 : 0);
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.section}`;
}

/**
 * A patch that applies this hunk alone.
 * @param {Hunk} hunk
 * @param {number} [offset] net lines added above the hunk by hunks applied since the diff was taken
 * @returns {string} latin1
 */
export function hunkPatch(hunk, offset = 0) {
  const lines = hunk.whole ? hunk.fileHeader : [...hunk.fileHeader, hunkHeader(hunk, offset), ...hunk.lines];
  return `${lines.join("\n")}\n`;
}

/**
 * The old-file line of a hunk's first change. Split pieces share context, so two of them can
 * start on the same line; their changes never do.
 * @param {Hunk} hunk
 */
function changeStart(hunk) {
  return hunk.oldStart + hunk.lines.findIndex(line => line[0] === "+" || line[0] === "-");
}

/**
 * Lines the hunks staged so far have added above `hunk` in the index.
 * @param {Hunk[]} hunks
 * @param {Hunk} hunk
 */
export function stagedOffset(hunks, hunk) {
  let offset = 0;
  for (const other of hunks) {
    if (other.state !== "staged" || other.whole || other.file !== hunk.file || changeStart(other) >= changeStart(hunk)) continue;
    const { added, deleted } = hunkStats(other);
    offset += added - deleted;
  }
  return offset;
}

/**
 * Splits a hunk at the unchanged lines between its changes, as `git add -p` does: neighbouring
 * pieces share the context between them. Returns null when there is nothing to split.
 * @param {Hunk} hunk
 * @returns {Hunk[] | null}
 */
export function splitHunk(hunk) {
  if (hunk.whole) return null;
  /** @type {Array<{ changed: boolean, lines: string[] }>} */
  const runs = [];
  for (const line of hunk.lines) {
    const changed = line[0] === "+" || line[0] === "-";
    const last = runs.at(-1);
    // A `\ No newline` marker belongs to the line above it.
    if (last && (line[0] === "\\" || last.changed === changed)) last.lines.push(line);
    else runs.push({ changed, lines: [line] });
  }
  if (runs.filter(run => run.changed).length < 2) return null;
  /** @type {Hunk[]} */
  const pieces = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const [index, run] of runs.entries()) {
    if (run.changed) {
      const before = index > 0 ? runs[index - 1].lines : [];
      const after = runs[index + 1]?.lines ?? [];
      pieces.push({
        ...hunk,
        oldStart: oldLine - count(before, " "),
        newStart: newLine - count(before, " "),
        lines: [...before, ...run.lines, ...after],
        state: "pending",
        rendered: undefined,
      });
    }
    oldLine += count(run.lines, " -");
    newLine += count(run.lines, " +");
  }
  return pieces;
}

/** @param {string} latin1 */
function decode(latin1) {
  return Buffer.from(latin1, "latin1").toString("utf8");
}

/**
 * Patch text as readable text: decoded, with every control character but tab removed.
 * @param {string} latin1
 * @returns {string}
 */
export function plainText(latin1) {
  return decode(latin1).replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "");
}

/**
 * One raw diff line for the screen: no controls, tabs expanded from the column after the marker.
 * @param {string} latin1
 * @returns {string}
 */
export function displayLine(latin1) {
  const text = plainText(latin1);
  if (!text.includes("\t")) return text;
  let out = "";
  let column = -1;
  for (const char of text) {
    const width = char === "\t" ? TAB_WIDTH - (Math.max(column, 0) % TAB_WIDTH) : 1;
    out += char === "\t" ? " ".repeat(width) : char;
    column += width;
  }
  return out;
}

/**
 * A path for the screen or a message.
 * @param {string} latin1
 * @returns {string}
 */
export function displayPath(latin1) {
  return plainText(latin1).replace(/\t/g, " ");
}

const UNSAFE = new RegExp([
  "\\x1b\\[([0-9;:]*)m", // SGR, the only sequence kept
  "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)?", // OSC, payload included
  "\\x1b\\[[0-?]*[ -/]*[@-~]?", // any other CSI
  "\\x1b[@-_]?",
  "[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f]",
].join("|"), "g");

/**
 * Delta output as screen lines: colours kept, every other escape sequence and control removed.
 * @param {string} latin1
 * @returns {string[]}
 */
export function displayColored(latin1) {
  const lines = latin1.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map(line => {
    const safe = decode(line).replace(UNSAFE, (match, sgr) => (sgr === undefined ? "" : match)).replace(/\t/g, "    ");
    return safe.includes("\x1b") ? `${safe}\x1b[0m` : safe;
  });
}
