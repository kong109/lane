// Decodes raw terminal stdin into dashboard input events. It only parses
// bytes: putting the terminal into raw mode, mouse capture and bracketed
// paste belongs to the caller.

/**
 * @typedef {{ type: "key", key: string, raw: string }} KeyEvent
 * @typedef {{ type: "paste", text: string }} PasteEvent
 * @typedef {{ type: "mouse", x: number, y: number, button: "left" | "right" | "up" | "down" }} MouseEvent
 * @typedef {KeyEvent | PasteEvent | MouseEvent} InputEvent
 * @typedef {{ length: number, event?: InputEvent, pasteStart?: true }} Token
 */

const ESC = "\x1b";
const PASTE_END = "\x1b[201~";
const CSI = /^\x1b\[([0-?]*)([ -/]*)([@-~])/;
const CSI_PARTIAL = /^\x1b\[[0-?]*[ -/]*$/;

/** Final byte of `CSI [1;mod] X` and `SS3 X` to key name. */
const LETTER_KEYS = {
  A: "Up", B: "Down", C: "Right", D: "Left", H: "Home", F: "End",
  P: "F1", Q: "F2", S: "F4", Z: "Shift+Tab",
};
// `CSI 1;mod R` is F3 but collides with a cursor position report, so only
// the SS3 form decodes as F3.
const SS3_KEYS = { ...LETTER_KEYS, R: "F3" };

/** First parameter of `CSI n [;mod] ~` to key name. */
const TILDE_KEYS = {
  1: "Home", 2: "Insert", 3: "Delete", 4: "End", 5: "PageUp", 6: "PageDown",
  7: "Home", 8: "End", 11: "F1", 12: "F2", 13: "F3", 14: "F4", 15: "F5",
  17: "F6", 18: "F7", 19: "F8", 20: "F9", 21: "F10", 23: "F11", 24: "F12",
};

/** Introducers of string sequences that run to BEL or ST: OSC, DCS, SOS, PM, APC. */
const STRING_INTRODUCERS = new Set(["]", "P", "X", "^", "_"]);

/**
 * @param {(event: InputEvent) => void} emit
 * @param {{ escapeTimeoutMs?: number }} [options] how long an unfinished
 *   escape sequence may wait for its next chunk before it is read as typed
 *   keys (a lone Esc) or dropped.
 */
export function createDecoder(emit, { escapeTimeoutMs = 30 } = {}) {
  const utf8 = new TextDecoder();
  let pending = "";
  /** @type {string | null} text of a bracketed paste still in progress */
  let paste = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;

  /** @param {boolean} final no more bytes will arrive for what is pending */
  function drain(final) {
    while (pending) {
      if (paste !== null) {
        const end = pending.indexOf(PASTE_END);
        if (end === -1) {
          const keep = partialSuffix(pending, PASTE_END);
          paste += pending.slice(0, pending.length - keep);
          pending = pending.slice(pending.length - keep);
          return;
        }
        const text = paste + pending.slice(0, end);
        pending = pending.slice(end + PASTE_END.length);
        paste = null;
        emit({ type: "paste", text });
        continue;
      }
      const token = scan(pending, final);
      if (!token) return;
      pending = pending.slice(token.length);
      if (token.pasteStart) paste = "";
      else if (token.event) emit(token.event);
    }
  }

  return {
    /** @param {Buffer | Uint8Array | string} chunk */
    write(chunk) {
      clearTimeout(timer);
      pending += typeof chunk === "string" ? chunk : utf8.decode(chunk, { stream: true });
      drain(false);
      if (pending && paste === null) {
        timer = setTimeout(() => drain(true), escapeTimeoutMs);
        timer.unref?.();
      }
    },
    end() {
      clearTimeout(timer);
      pending += utf8.decode();
      drain(true);
      if (paste !== null) {
        const text = paste + pending;
        pending = "";
        paste = null;
        emit({ type: "paste", text });
      }
    },
  };
}

/**
 * Reads one token from the front of `s`. Returns null when `s` holds only
 * the start of a sequence and more bytes may follow.
 * @param {string} s
 * @param {boolean} final
 * @returns {Token | null}
 */
function scan(s, final) {
  if (s[0] !== ESC) return single(s);
  if (s.length === 1) return final ? keyToken("Esc", ESC) : null;
  const kind = s[1];
  if (kind === ESC) return keyToken("Esc", ESC);
  if (kind === "[") return csi(s, final);
  if (kind === "O") return ss3(s, final);
  if (STRING_INTRODUCERS.has(kind)) return stringSequence(s, final);
  return alt(s);
}

/**
 * @param {string} s
 * @param {boolean} final
 * @returns {Token | null}
 */
function csi(s, final) {
  const match = CSI.exec(s);
  if (!match) {
    if (!CSI_PARTIAL.test(s)) {
      const interrupted = s.slice(2).search(/[\x00-\x1f]/);
      return interrupted < 0 ? alt(s) : { length: interrupted + 2 };
    }
    return final ? unfinished(s) : null;
  }
  const [whole, params, intermediates, finalByte] = match;
  const length = whole.length;
  // Legacy X10 mouse report: three raw bytes follow `CSI M`.
  if (finalByte === "M" && !params && !intermediates) {
    if (s.length >= length + 3) return { length: length + 3 };
    return final ? { length: s.length } : null;
  }
  if (params[0] === "<") return { length, event: sgrMouse(params.slice(1), finalByte) };
  // Private-marker parameters and intermediates only appear in terminal
  // responses (device attributes, mode reports), which the dashboard drops.
  if (intermediates || /^[<=>?]/.test(params)) return { length };
  const [first, mod, third] = params.split(";");
  // Enter with modifiers: kitty's `CSI 13;mod u`, and xterm's modifyOtherKeys `CSI 27;mod;13 ~`.
  if (finalByte === "u") return enter(first, mod, whole);
  if (finalByte === "~") {
    if (first === "200") return { length, pasteStart: true };
    if (first === "27") return enter(third, mod, whole);
    const name = TILDE_KEYS[/** @type {keyof typeof TILDE_KEYS} */ (first)];
    return name ? keyToken(withModifiers(name, mod), whole) : { length };
  }
  const name = LETTER_KEYS[/** @type {keyof typeof LETTER_KEYS} */ (finalByte)];
  if (!name) return { length };
  return keyToken(finalByte === "Z" ? name : withModifiers(name, mod), whole);
}

/**
 * An extended key report, read only for Enter and keypad Enter; other keys are dropped, as are
 * releases and modifiers beyond Shift, Alt and Ctrl.
 * @param {string | undefined} code
 * @param {string | undefined} param modifier, then optionally `:event-type`
 * @param {string} raw
 * @returns {Token}
 */
function enter(code, param, raw) {
  const [mod, type] = (param ?? "").split(":");
  // Caps Lock (64) and Num Lock (128) do not change what the key means.
  const bits = (Number(mod || 1) - 1) & ~(64 | 128);
  if ((code !== "13" && code !== "57414") || type === "3" || bits < 0 || bits > 7) return { length: raw.length };
  return keyToken(withModifiers("Enter", String(bits + 1)), raw);
}

/**
 * @param {string} s
 * @param {boolean} final
 * @returns {Token | null}
 */
function ss3(s, final) {
  if (s.length < 3) return final ? unfinished(s) : null;
  const name = SS3_KEYS[/** @type {keyof typeof SS3_KEYS} */ (s[2])];
  return name ? keyToken(name, s.slice(0, 3)) : { length: 3 };
}

/**
 * Consumes an OSC, DCS, SOS, PM or APC sequence through its BEL or ST
 * terminator. All of them are terminal responses here.
 * @param {string} s
 * @param {boolean} final
 * @returns {Token | null}
 */
function stringSequence(s, final) {
  for (let i = 2; i < s.length; i++) {
    if (s[i] === "\x07") return { length: i + 1 };
    if (s[i] === ESC && s[i + 1] === "\\") return { length: i + 2 };
  }
  return final ? unfinished(s) : null;
}

/**
 * An escape sequence that never finished: two bytes are Alt plus a key the
 * user typed, anything longer is a cut-off terminal response.
 * @param {string} s
 * @returns {Token}
 */
function unfinished(s) {
  return s.length === 2 ? alt(s) : { length: s.length };
}

/**
 * `ESC` followed by a key: the Alt (Meta) chord most terminals send.
 * @param {string} s
 * @returns {Token}
 */
function alt(s) {
  const next = /** @type {Token & { event: KeyEvent }} */ (single(s.slice(1)));
  const key = next.event.key;
  const chord = key.startsWith("Ctrl+") ? `Ctrl+Alt+${key.slice(5)}` : `Alt+${key}`;
  return keyToken(chord, s.slice(0, 1 + next.length));
}

/**
 * @param {string} s
 * @returns {Token}
 */
function single(s) {
  const ch = String.fromCodePoint(/** @type {number} */ (s.codePointAt(0)));
  return keyToken(controlName(ch), ch);
}

/** @param {string} ch one code point */
function controlName(ch) {
  const code = /** @type {number} */ (ch.codePointAt(0));
  if (ch === "\r" || ch === "\n") return "Enter";
  if (ch === "\t") return "Tab";
  if (code === 0x7f || code === 0x08) return "Backspace";
  if (code === 0x1b) return "Esc";
  if (code === 0) return "Ctrl+Space";
  if (code < 0x1b) return `Ctrl+${String.fromCharCode(code + 0x60)}`;
  if (code < 0x20) return `Ctrl+${String.fromCharCode(code + 0x40)}`;
  return ch;
}

/**
 * @param {string} key
 * @param {string} raw
 * @returns {Token}
 */
function keyToken(key, raw) {
  return { length: raw.length, event: { type: "key", key, raw } };
}

/**
 * Applies an xterm modifier parameter (1 + Shift 1 | Alt 2 | Ctrl 4).
 * @param {string} name
 * @param {string | undefined} param
 */
function withModifiers(name, param) {
  const bits = Number(param) - 1;
  if (!(bits > 0)) return name;
  return `${bits & 4 ? "Ctrl+" : ""}${bits & 2 ? "Alt+" : ""}${bits & 1 ? "Shift+" : ""}${name}`;
}

/**
 * Decodes `CSI < b ; x ; y M|m`. Only presses of the left and right buttons
 * and vertical wheel steps produce events.
 * @param {string} params
 * @param {string} finalByte
 * @returns {MouseEvent | undefined}
 */
function sgrMouse(params, finalByte) {
  const match = /^(\d+);(\d+);(\d+)$/.exec(params);
  if (!match || finalByte !== "M") return undefined;
  const [code, x, y] = match.slice(1).map(Number);
  if (code > 127 || (code & 32) || x < 1 || y < 1 || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return undefined;
  const low = code & 3;
  const button = code & 64
    ? (low === 0 ? "up" : low === 1 ? "down" : undefined)
    : (low === 0 ? "left" : low === 2 ? "right" : undefined);
  if (!button) return undefined;
  return { type: "mouse", x: x - 1, y: y - 1, button };
}

/**
 * Length of the longest proper prefix of `marker` that `s` ends with.
 * @param {string} s
 * @param {string} marker
 */
function partialSuffix(s, marker) {
  for (let n = Math.min(s.length, marker.length - 1); n > 0; n--) {
    if (s.endsWith(marker.slice(0, n))) return n;
  }
  return 0;
}
