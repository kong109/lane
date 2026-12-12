import { describe, expect, test } from "bun:test";
import { REFUSED_MESSAGE } from "../scripts/lib/dashboard/actions-rex.mjs";
import { jumpToPrompt } from "../scripts/lib/dashboard/prompt-jump.mjs";
import { createDriver, encodeRef } from "../scripts/lib/drivers/rex.mjs";

const rows = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix} ${i}`);

/** Two identical prompts with different output above them. */
const SCROLLBACK = [...rows("intro", 20), "> continue", ...rows("first answer", 20), "> continue", ...rows("second answer", 20)];
const FIRST = 20;
const SECOND = 41;

const historyOf = (lines) => ({
  preview: lines.join("\n"),
  entries: lines.flatMap((line, i) => (line.includes("> ") ? [{ line: i, text: "continue", timestamp: null }] : [])),
});
const entryAt = (line, text = "continue") => ({ line, text, timestamp: null });

test("a log record without a line cannot focus or scroll a terminal", async () => {
  const entry = entryAt(null);
  const history = { preview: "> continue", entries: [entry] };
  await expect(jumpToPrompt({}, { mux: "rex", session: "live" }, history, entry)).rejects.toThrow("no pane location");
});

const ref = (host = null) =>
  encodeRef({ v: 1, kind: "window", host, sessionId: "session:work", windowId: "window:old", blockId: "block:agent" });

const json = (value) => ({ stdout: JSON.stringify(value) });
const resolved = (session, window) =>
  json({ results: [{ status: "resolved", target: { session_id: session, window_id: window } }] });
const APP = { client_id: "client:app", info: { kind: "app", label: "desk" }, session_ids: ["session:home"] };

/** A fake Rex, one app showing the dashboard in block:me and an agent in block:agent, 10 rows tall. */
function rexWorld({ env = { REX_BLOCK: "block:me" }, perform = () => ({}), height = 10 } = {}) {
  const calls = [];
  const focused = [];
  const exec = async (argv) => {
    let args = argv.slice(2);
    const host = args[0] === "-S" ? args[1] : null;
    if (host !== null) args = args.slice(2);
    calls.push({ host, args });
    const [a, b, c, d] = args;
    let answer;
    if (c === "target.resolve") {
      answer = JSON.parse(d).queries[0] === "block:me" ? resolved("session:home", "window:dash") : resolved("session:work", "window:agents");
    } else if (c === "client.list") answer = json({ clients: [APP] });
    else if (c === "client.perform") answer = perform(JSON.parse(d));
    else if (a === "block" && b === "call") {
      answer = json(args.includes("block:me") ? { rows: 50, owner: "client:app" } : { rows: height, owner: "client:app" });
    } else if (a === "block" && b === "focus") answer = {};
    else throw new Error(`unexpected rex call: ${args.join(" ")}`);
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  const driver = { id: "rex", alive: async () => true, focus: async (session) => void focused.push(session) };
  const context = { env, local: { os: "linux", exec }, driverFor: async () => driver };
  const performed = () => calls.filter((call) => call.args[2] === "client.perform").map((call) => ({ host: call.host, ...JSON.parse(call.args[3]) }));
  const scrolls = () => performed().filter((request) => request.action.startsWith("client.scroll"));
  return { context, calls, focused, performed, scrolls };
}

const rowOf = (session, mux = "rex") => ({ handle: "alpha", mux, session });
const captures = (...screens) => {
  let n = 0;
  return { capturePromptPane: async () => screens[Math.min(n++, screens.length - 1)].join("\n") };
};
/** How far back the app was told to scroll from the bottom. */
const back = (world) => world.scrolls().find((request) => request.action === "client.scroll.lines")?.args.count;

describe("jumpToPrompt in Rex", () => {
  test("shows the pane, then scrolls that app back from the bottom to the prompt", async () => {
    const world = rexWorld();
    await jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));

    expect(world.performed().map(({ client_id, action, args }) => [client_id, action, args])).toEqual([
      ["client:app", "session.select", { session_id: "session:work", window_id: "window:agents" }],
      ["client:app", "client.scroll.bottom", undefined],
      // 62 rows, the prompt at row 41, a pane 10 rows tall.
      ["client:app", "client.scroll.lines", { count: -11 }],
    ]);
  });

  test("jumps to the placeholder for an expanded paste selected from history", async () => {
    const world = rexWorld();
    const pane = [...SCROLLBACK];
    pane[SECOND] = "❯ [Pasted text #1 +2 lines]";
    const entry = entryAt(SECOND, "use the following plan\nfirst step\nlast step");
    const history = { preview: pane.join("\n"), entries: [entry] };
    await jumpToPrompt(world.context, rowOf(ref()), history, entry, captures(pane));
    expect(back(world)).toBe(-11);
  });

  test("counts output that arrived after the history was read, styled or not", async () => {
    const later = [...SCROLLBACK, ...rows("new", 7)].map((line) => `\u001b[38:2:1:2:3m${line}\u001b[0m   `);
    for (const [line, count] of [[FIRST, -39], [SECOND, -18]]) {
      const world = rexWorld();
      await jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(line), captures(later));
      expect(back(world)).toBe(count);
    }
  });

  test("finds the chosen repeat after old rows fell off the top", async () => {
    const world = rexWorld();
    await jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK.slice(12)));
    expect(back(world)).toBe(-11);
  });

  test("uses the capture taken after the pane was shown", async () => {
    const world = rexWorld();
    const grown = [...SCROLLBACK, ...rows("new", 5)];
    await jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK, grown));
    expect(back(world)).toBe(-16);
  });

  test("a prompt already on the last screen only goes to the bottom", async () => {
    const world = rexWorld({ height: 40 });
    await jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    expect(world.scrolls().map((request) => request.action)).toEqual(["client.scroll.bottom"]);
  });

  test("scrolls on the other server for a remote pane", async () => {
    const world = rexWorld();
    await jumpToPrompt(world.context, rowOf(ref("box")), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    expect(world.scrolls().map((request) => [request.host, request.client_id, request.timeout_ms])).toEqual([
      ["box", "client:app", 10000],
      ["box", "client:app", 10000],
    ]);
  });

  test("moves nothing when the chosen prompt is gone, even if the same words remain", async () => {
    const onlySecondLeft = SCROLLBACK.slice(FIRST + 5);
    const cleared = ["welcome", "> continue", "ok"];
    for (const screen of [onlySecondLeft, cleared, []]) {
      const world = rexWorld();
      const jump = jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(FIRST), captures(screen));
      await expect(jump).rejects.toThrow("no longer in the scrollback of 'alpha'. Press Enter to preview it here.");
      expect(world.calls).toEqual([]);
      expect(world.focused).toEqual([]);
    }
  });

  test("refuses a history whose row does not show its prompt", async () => {
    const world = rexWorld();
    const jump = jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND, "deploy it"), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow("no longer in the scrollback");
    expect(world.calls).toEqual([]);
  });

  test("does not scroll when no app is known to show the pane", async () => {
    const world = rexWorld({ env: {} });
    const jump = jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow("could not scroll it: no Rex.app answered");
    expect(world.focused).toEqual([ref()]);
    expect(world.scrolls()).toEqual([]);
  });

  test("reports an app that refuses to scroll", async () => {
    const world = rexWorld({
      perform: (request) => (request.action === "session.select" ? {} : { code: 1, stderr: "client.perform: code=refused" }),
    });
    const jump = jumpToPrompt(world.context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow(REFUSED_MESSAGE);
  });
});

describe("jumpToPrompt elsewhere", () => {
  test("says Enter still previews in a multiplexer it cannot scroll", async () => {
    const context = { env: {}, driverFor: async () => ({ id: "herdr", alive: async () => true }) };
    const jump = jumpToPrompt(context, rowOf("herdr:x", "herdr"), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow("works in Rex and tmux, not herdr. Press Enter to preview it here.");
  });

  test("refuses when the agent's pane is gone", async () => {
    const context = { env: {}, driverFor: async () => ({ id: "rex", alive: async () => false }) };
    const jump = jumpToPrompt(context, rowOf(ref()), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow("The agent in 'alpha' is gone");
  });

  const TMUX = "tmux:window:@1:%2:10-20";

  /** A fake tmux whose pane wraps every "first answer" row in two, as `capture-pane` without `-J` shows it. */
  function tmuxWorld({ epoch = "10-20", inMode = "0", history = 70 } = {}) {
    const calls = [];
    const focused = [];
    const wrapped = SCROLLBACK.flatMap((line) => (line.startsWith("first answer") ? ["first ", line.slice(6)] : [line]));
    const exec = async (argv) => {
      const args = argv.slice(1);
      calls.push(args);
      let stdout = "";
      if (args[0] === "display-message") stdout = `${epoch} ${inMode}\n`;
      if (args[0] === "capture-pane") {
        const split = args.find((arg) => arg.endsWith(" #{history_size}")).split(" ")[0];
        stdout = `${SCROLLBACK.join("\n")}\n\n${split} ${history}\n${wrapped.join("\n")}\n\n`;
      }
      return { code: 0, stdout, stderr: "" };
    };
    const driver = { id: "tmux", alive: async () => true, focus: async (session) => void focused.push(session) };
    const context = { env: {}, local: { exec }, driverFor: async () => driver };
    const keys = () => calls.filter((args) => args[0] === "send-keys").map((args) => args.slice(1));
    return { context, calls, focused, keys };
  }

  test("tmux opens copy mode and counts wrapped rows from the top of history", async () => {
    const world = tmuxWorld();
    await jumpToPrompt(world.context, rowOf(TMUX, "tmux"), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));

    expect(world.focused).toEqual([TMUX]);
    expect(world.calls).toContainEqual(["copy-mode", "-t", "%2"]);
    expect(world.keys()).toEqual([
      ["-X", "-t", "%2", "history-top"],
      // Row 41 of the joined capture, after 20 rows that each take two.
      ["-X", "-t", "%2", "-N", "61", "scroll-down"],
    ]);
  });

  test("tmux leaves an old copy mode first, and stays out of it for a prompt on screen", async () => {
    const world = tmuxWorld({ inMode: "1", history: 30 });
    await jumpToPrompt(world.context, rowOf(TMUX, "tmux"), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    expect(world.keys()).toEqual([["-X", "-t", "%2", "cancel"]]);
    expect(world.calls.some((args) => args[0] === "copy-mode")).toBe(false);
  });

  test("tmux refuses a reference from an earlier server", async () => {
    const world = tmuxWorld({ epoch: "99-99" });
    const jump = jumpToPrompt(world.context, rowOf(TMUX, "tmux"), historyOf(SCROLLBACK), entryAt(SECOND), captures(SCROLLBACK));
    await expect(jump).rejects.toThrow("is gone");
    expect(world.keys()).toEqual([]);
  });
});

describe("Rex physical capture", () => {
  const pane = encodeRef({ v: 1, kind: "pane", host: null, sessionId: "session:s", windowId: "window:w", blockId: "block:b" });

  function driverPrinting(stdout) {
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      return { code: 0, stdout, stderr: "" };
    };
    return { driver: createDriver({ transport: { run }, env: {} }), calls };
  }

  test("keeps wrapped rows and blank rows at the bottom, without counting the final newline", async () => {
    const { driver, calls } = driverPrinting("one\ntwo\n\n\n");
    expect(await driver.capture(pane, { styled: true, physical: true })).toBe("one\ntwo\n\n");
    expect(await driver.capture(pane, { lines: 3, styled: true, physical: true })).toBe("two\n\n");
    for (const args of calls) {
      expect(args).toContain("--format=vt");
      expect(args).not.toContain("--trim");
      expect(args).not.toContain("--unwrap");
    }
  });

  test("a capture without it still trims and unwraps", async () => {
    const { driver, calls } = driverPrinting("one\ntwo\n");
    expect(await driver.capture(pane, { lines: 5 })).toBe("one\ntwo");
    expect(calls[0]).toContain("--trim");
    expect(calls[0]).toContain("--unwrap");
  });
});
