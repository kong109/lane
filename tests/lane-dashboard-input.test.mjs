import { describe, expect, test } from "bun:test";
import { createDecoder } from "../scripts/lib/dashboard/input.mjs";

/** @typedef {import("../scripts/lib/dashboard/input.mjs").InputEvent} InputEvent */

/**
 * Feeds each chunk to a fresh decoder, ends it, and returns every event.
 * @param {(string | Buffer)[]} chunks
 */
function decode(...chunks) {
  /** @type {InputEvent[]} */
  const events = [];
  const decoder = createDecoder((event) => events.push(event));
  for (const chunk of chunks) decoder.write(chunk);
  decoder.end();
  return events;
}

/** @param {(string | Buffer)[]} chunks */
function keys(...chunks) {
  return decode(...chunks).map((event) => (event.type === "key" ? event.key : event));
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("keys", () => {
  test("printable characters, including space and multi-byte UTF-8, are literal keys", () => {
    expect(keys("a Z1é漢🎉")).toEqual(["a", " ", "Z", "1", "é", "漢", "🎉"]);
    expect(keys(Buffer.from("é🎉"))).toEqual(["é", "🎉"]);
  });

  test("control bytes name their keys", () => {
    expect(keys("\r\n\t\x7f\x08\x03\x15\x04\x00\x1c")).toEqual([
      "Enter", "Enter", "Tab", "Backspace", "Backspace",
      "Ctrl+c", "Ctrl+u", "Ctrl+d", "Ctrl+Space", "Ctrl+\\",
    ]);
  });

  test("CSI and SS3 navigation keys", () => {
    expect(keys(
      "\x1b[A\x1b[B\x1b[C\x1b[D",
      "\x1bOA\x1bOB\x1bOC\x1bOD",
      "\x1b[H\x1b[F\x1bOH\x1bOF\x1b[1~\x1b[4~\x1b[7~\x1b[8~",
      "\x1b[5~\x1b[6~\x1b[3~\x1b[2~\x1b[Z",
      "\x1bOP\x1bOR\x1b[15~\x1b[24~",
    )).toEqual([
      "Up", "Down", "Right", "Left",
      "Up", "Down", "Right", "Left",
      "Home", "End", "Home", "End", "Home", "End", "Home", "End",
      "PageUp", "PageDown", "Delete", "Insert", "Shift+Tab",
      "F1", "F3", "F5", "F12",
    ]);
  });

  test("xterm modifier parameters prefix the key name", () => {
    expect(keys("\x1b[1;5A\x1b[1;2B\x1b[1;3C\x1b[1;8D\x1b[3;5~\x1b[1;1H")).toEqual([
      "Ctrl+Up", "Shift+Down", "Alt+Right", "Ctrl+Alt+Shift+Left", "Ctrl+Delete", "Home",
    ]);
  });

  test("Esc followed by a key in the same chunk is an Alt chord", () => {
    expect(keys("\x1bx", "\x1b\x7f", "\x1b\r")).toEqual(["Alt+x", "Alt+Backspace", "Alt+Enter"]);
  });

  test("double Esc yields Esc then whatever the second starts", () => {
    expect(keys("\x1b\x1b[A")).toEqual(["Esc", "Up"]);
  });

  test("raw carries the bytes that produced the key", () => {
    expect(decode("q\x1b[1;5A\x1bx")).toEqual([
      { type: "key", key: "q", raw: "q" },
      { type: "key", key: "Ctrl+Up", raw: "\x1b[1;5A" },
      { type: "key", key: "Alt+x", raw: "\x1bx" },
    ]);
  });
});

describe("lone Esc and fragments", () => {
  test("a lone Esc is emitted once the escape timeout passes", async () => {
    /** @type {InputEvent[]} */
    const events = [];
    const decoder = createDecoder((event) => events.push(event), { escapeTimeoutMs: 5 });
    decoder.write("\x1b");
    expect(events).toEqual([]);
    await sleep(30);
    expect(events).toEqual([{ type: "key", key: "Esc", raw: "\x1b" }]);
  });

  test("an escape sequence split across chunks inside the timeout is one key", async () => {
    /** @type {InputEvent[]} */
    const events = [];
    const decoder = createDecoder((event) => events.push(event), { escapeTimeoutMs: 20 });
    decoder.write("\x1b");
    decoder.write("[");
    decoder.write("1;5");
    decoder.write("A");
    await sleep(40);
    expect(events).toEqual([{ type: "key", key: "Ctrl+Up", raw: "\x1b[1;5A" }]);
  });

  test("end() flushes a pending lone Esc", () => {
    expect(keys("\x1b")).toEqual(["Esc"]);
  });

  test("an unfinished two-byte prefix times out as an Alt chord", () => {
    expect(keys("\x1b[")).toEqual(["Alt+["]);
    expect(keys("\x1bO")).toEqual(["Alt+O"]);
  });

  test("a cut-off longer sequence is dropped, not typed", () => {
    expect(keys("\x1b[1;5")).toEqual([]);
    expect(keys("\x1b]11;rgb:00")).toEqual([]);
  });

  test("a stream decodes the same whole or one byte per chunk", () => {
    const stream = Buffer.from(
      "hé🎉\x1b[A\x1bOB\x1b[1;5C\x1b[3~\x1bx\x1b[Z"
        + "\x1b[200~pasted\r\x1b[A line\x1b[201~"
        + "\x1b[<0;10;5M\x1b[<65;1;1M\x1b]11;rgb:1/2/3\x07\x1b[2;3R"
        + "q",
    );
    const whole = decode(stream);
    const bytes = decode(...[...stream].map((byte) => Buffer.from([byte])));
    expect(bytes).toEqual(whole);
    expect(whole).toEqual([
      { type: "key", key: "h", raw: "h" },
      { type: "key", key: "é", raw: "é" },
      { type: "key", key: "🎉", raw: "🎉" },
      { type: "key", key: "Up", raw: "\x1b[A" },
      { type: "key", key: "Down", raw: "\x1bOB" },
      { type: "key", key: "Ctrl+Right", raw: "\x1b[1;5C" },
      { type: "key", key: "Delete", raw: "\x1b[3~" },
      { type: "key", key: "Alt+x", raw: "\x1bx" },
      { type: "key", key: "Shift+Tab", raw: "\x1b[Z" },
      { type: "paste", text: "pasted\r\x1b[A line" },
      { type: "mouse", x: 9, y: 4, button: "left" },
      { type: "mouse", x: 0, y: 0, button: "down" },
      { type: "key", key: "q", raw: "q" },
    ]);
  });
});

describe("bracketed paste", () => {
  test("paste text is verbatim", () => {
    expect(decode("\x1b[200~a\r\nb\rc\x1bq\x03\x1b[201~x")).toEqual([
      { type: "paste", text: "a\r\nb\rc\x1bq\x03" },
      { type: "key", key: "x", raw: "x" },
    ]);
  });

  test("an end marker split across chunks closes the paste", () => {
    expect(decode("\x1b[200~ab\x1b[2", "01", "~")).toEqual([{ type: "paste", text: "ab" }]);
  });

  test("a paste waits past the escape timeout for its end marker", async () => {
    /** @type {InputEvent[]} */
    const events = [];
    const decoder = createDecoder((event) => events.push(event), { escapeTimeoutMs: 5 });
    decoder.write("\x1b[200~one \x1b");
    await sleep(30);
    expect(events).toEqual([]);
    decoder.write("[201~");
    expect(events).toEqual([{ type: "paste", text: "one " }]);
  });

  test("end() emits an unterminated paste instead of losing it", () => {
    expect(decode("\x1b[200~half")).toEqual([{ type: "paste", text: "half" }]);
  });

  test("a stray end marker outside a paste is dropped", () => {
    expect(keys("\x1b[201~a")).toEqual(["a"]);
  });
});

describe("mouse", () => {
  test("SGR presses and wheel steps are zero-based events", () => {
    expect(decode(
      "\x1b[<0;1;1M\x1b[<2;80;24M\x1b[<64;5;6M\x1b[<65;5;6M",
      "\x1b[<4;3;3M\x1b[<16;3;3M",
    )).toEqual([
      { type: "mouse", x: 0, y: 0, button: "left" },
      { type: "mouse", x: 79, y: 23, button: "right" },
      { type: "mouse", x: 4, y: 5, button: "up" },
      { type: "mouse", x: 4, y: 5, button: "down" },
      { type: "mouse", x: 2, y: 2, button: "left" },
      { type: "mouse", x: 2, y: 2, button: "left" },
    ]);
  });

  test("releases, motion, middle button and horizontal wheel are dropped", () => {
    expect(keys(
      "\x1b[<0;1;1m\x1b[<32;4;4M\x1b[<35;4;4M\x1b[<1;2;2M\x1b[<66;1;1M\x1b[<67;1;1M",
      "k",
    )).toEqual(["k"]);
  });

  test("legacy X10 reports are dropped with their payload bytes", () => {
    expect(keys("\x1b[M qq", "j")).toEqual(["j"]);
  });
});

describe("terminal responses", () => {
  test("reports and queries answers are discarded between keys", () => {
    expect(keys(
      "a\x1b[12;40R",
      "\x1b[?62;22c",
      "\x1b[>1;10;0c",
      "\x1b[?2004;1$y",
      "\x1b[I\x1b[O",
      "\x1b[?1u",
      "\x1b]11;rgb:ffff/ffff/ffff\x07",
      "\x1b]10;rgb:0/0/0\x1b\\",
      "\x1bP>|xterm(390)\x1b\\",
      "\x1b_Gi=1;OK\x1b\\",
      "b",
    )).toEqual(["a", "b"]);
  });

  test("a response split across chunks is still discarded", () => {
    expect(keys("\x1b]11;rgb:ff", "ff/0/0", "\x1b", "\\z")).toEqual(["z"]);
  });
});

test("resumes on a fresh escape or control key after an interrupted report", () => {
  expect(keys("\x1b[?1;\x1b[D\x1b[3;\x03")).toEqual(["Left", "Ctrl+c"]);
});

test("does not turn extra mouse buttons or invalid coordinates into clicks", () => {
  expect(decode("\x1b[<128;1;1M\x1b[<0;0;1M\x1b[<2;4;0M")).toEqual([]);
});

test("partial paste markers stay in the pasted text", () => {
  const text = "q\r\né🦊\t\x03\x1b[A\x1b[<2;1;1M\x1b[201!\x1b[20";
  expect(decode("\x1b[200~", text, "\x1b[201~")).toEqual([{ type: "paste", text }]);
});

test("modified control keys use the same order as navigation keys", () => {
  expect(keys("\x1b\x11")).toEqual(["Ctrl+Alt+q"]);
});
