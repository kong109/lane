import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { submitPath, updateSubmit } from "../scripts/lib/prompt-hooks/submit.mjs";

const LANE = "'/opt/lane/bin/lane' prompt-record --kind test";
const OTHER = "/usr/local/bin/audit-prompt";

const KINDS = /** @type {const} */ (["claude", "codex", "gemini", "copilot", "grok", "kiro-cli"]);

/** What each CLI's file holds when Lane's hook is the only thing in it. */
const ONLY_LANE = {
  claude: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: LANE }] }] } },
  codex: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: LANE }] }] } },
  grok: { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: LANE }] }] } },
  gemini: { hooks: { BeforeAgent: [{ hooks: [{ type: "command", command: LANE }] }] } },
  copilot: { version: 1, hooks: { userPromptSubmitted: [{ type: "command", bash: LANE, powershell: LANE }] } },
  "kiro-cli": {
    version: "v1",
    hooks: [{ name: "lane-prompt-submit", trigger: "UserPromptSubmit", action: { type: "command", command: LANE } }],
  },
};

/** A file the user already filled, with nothing of Lane's in it. */
const USER_CONFIG = {
  claude: {
    permissions: { allow: ["Bash(ls:*)"], deny: ["Read(./.env)"] },
    enabledPlugins: { "tools@market": true },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/opt/guard.sh", timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: OTHER }] }],
    },
  },
  codex: {
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "/opt/notify.sh" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: OTHER, timeout: 5 }] }],
    },
  },
  grok: {
    hooks: {
      SessionStart: [{ hooks: [{ type: "http", url: "http://127.0.0.1:1/start" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: OTHER, failClosed: true }] }],
    },
  },
  gemini: {
    security: { folderTrust: { enabled: true } },
    hooksConfig: { enabled: true, disabled: [] },
    hooks: { BeforeAgent: [{ matcher: "*", hooks: [{ name: "audit", type: "command", command: OTHER }] }] },
  },
  copilot: {
    version: 1,
    hooks: {
      sessionEnd: [{ type: "command", bash: "/opt/bye.sh", timeoutSec: 5 }],
      userPromptSubmitted: [{ bash: OTHER }, { type: "command", exec: "/opt/audit", args: ["--prompt"] }],
    },
  },
  "kiro-cli": {
    version: "v1",
    hooks: [
      { name: "lint", trigger: "PostFileSave", matcher: "\\.ts$", action: { type: "command", command: "npx eslint" } },
      { name: "audit", trigger: "UserPromptSubmit", action: { type: "command", command: OTHER }, timeout: 5 },
    ],
  },
};

/** @template T @param {T} value @returns {T} */
function frozen(value) {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

describe("submitPath", () => {
  const home = join(tmpdir(), "lane-submit-home");

  test.each([
    ["claude", [".claude", "settings.json"]],
    ["codex", [".codex", "hooks.json"]],
    ["gemini", [".gemini", "settings.json"]],
    ["copilot", [".copilot", "hooks", "lane-prompt-submit.json"]],
    ["grok", [".grok", "hooks", "lane-prompt-submit.json"]],
    ["kiro-cli", [".kiro", "hooks", "lane-prompt-submit.json"]],
  ])("%s reads its hook below the home directory", (kind, parts) => {
    expect(submitPath(kind, { home, env: {} })).toBe(join(home, ...parts));
    expect(submitPath(kind, { home })).toBe(join(home, ...parts));
  });

  test.each([
    ["claude", "CLAUDE_CONFIG_DIR", ["settings.json"]],
    ["codex", "CODEX_HOME", ["hooks.json"]],
    ["copilot", "COPILOT_HOME", ["hooks", "lane-prompt-submit.json"]],
    ["grok", "GROK_HOME", ["hooks", "lane-prompt-submit.json"]],
    ["gemini", "GEMINI_CLI_HOME", [".gemini", "settings.json"]],
  ])("%s follows %s", (kind, name, parts) => {
    const moved = join(tmpdir(), "lane-submit-moved");
    expect(submitPath(kind, { home, env: { [name]: moved } })).toBe(join(moved, ...parts));
  });

  test("an empty override counts as unset", () => {
    expect(submitPath("codex", { home, env: { CODEX_HOME: "" } })).toBe(join(home, ".codex", "hooks.json"));
  });

  test("another CLI's variable moves nothing", () => {
    const env = { CODEX_HOME: join(tmpdir(), "elsewhere") };
    expect(submitPath("claude", { home, env })).toBe(join(home, ".claude", "settings.json"));
    expect(submitPath("kiro-cli", { home, env })).toBe(join(home, ".kiro", "hooks", "lane-prompt-submit.json"));
  });

  test.each(["vibe", "muse", "", "toString"])("%p has no JSON prompt hook", kind => {
    expect(submitPath(kind, { home, env: {} })).toBeNull();
  });

  test("a relative override is refused, since only the CLI knows what it is relative to", () => {
    expect(() => submitPath("grok", { home, env: { GROK_HOME: "relative/grok" } })).toThrow(/GROK_HOME must be an absolute path/);
  });

  test.each(["", "relative/home"])("a home directory of %p is refused", bad => {
    expect(() => submitPath("claude", { home: bad, env: {} })).toThrow(/home directory must be an absolute path/);
  });
});

describe.each(KINDS)("updateSubmit for %s", kind => {
  test("writes the CLI's own hook shape into an empty file", () => {
    expect(updateSubmit(kind, {}, LANE, true)).toEqual(ONLY_LANE[kind]);
  });

  test("adds the hook once however often it is turned on", () => {
    const once = updateSubmit(kind, USER_CONFIG[kind], LANE, true);
    expect(updateSubmit(kind, once, LANE, true)).toEqual(once);
    expect(JSON.stringify(once).split(LANE).length - 1).toBe(kind === "copilot" ? 2 : 1);
  });

  test("turning it on and off again leaves the user's file as it was", () => {
    const on = updateSubmit(kind, USER_CONFIG[kind], LANE, true);
    expect(on).not.toEqual(USER_CONFIG[kind]);
    const off = updateSubmit(kind, on, LANE, false);
    expect(off).toEqual(USER_CONFIG[kind]);
    expect(updateSubmit(kind, off, LANE, false)).toEqual(USER_CONFIG[kind]);
  });

  test("turning it on keeps everything the user had", () => {
    const on = updateSubmit(kind, USER_CONFIG[kind], LANE, true);
    expect(JSON.stringify(on)).toContain(JSON.stringify(OTHER));
    for (const [key, value] of Object.entries(USER_CONFIG[kind])) {
      if (key !== "hooks") expect(on[key]).toEqual(value);
    }
  });

  test("turning it off where it never was changes nothing", () => {
    expect(updateSubmit(kind, USER_CONFIG[kind], LANE, false)).toEqual(USER_CONFIG[kind]);
    expect(updateSubmit(kind, {}, LANE, false)).toEqual({});
  });

  test("removes only the exact command", () => {
    const lookalikes = [`${LANE} --verbose`, ` ${LANE}`, LANE.toUpperCase(), `exec ${LANE}`];
    let config = USER_CONFIG[kind];
    for (const command of lookalikes) config = updateSubmit(kind, config, command, true);
    const withLane = updateSubmit(kind, config, LANE, true);
    expect(updateSubmit(kind, withLane, LANE, false)).toEqual(config);
  });

  test("never changes the object it is given", () => {
    const input = frozen(structuredClone(updateSubmit(kind, USER_CONFIG[kind], LANE, true)));
    const before = JSON.stringify(input);
    updateSubmit(kind, input, LANE, true);
    updateSubmit(kind, input, LANE, false);
    updateSubmit(kind, input, `${LANE} --second`, true);
    expect(JSON.stringify(input)).toBe(before);
  });

  test("refuses a file whose top level is not an object", () => {
    for (const bad of [null, [], "{}", 7]) {
      expect(() => updateSubmit(kind, bad, LANE, true)).toThrow(/malformed: the top level must be an object/);
      expect(() => updateSubmit(kind, bad, LANE, false)).toThrow(/malformed: the top level must be an object/);
    }
  });

  test("refuses a command that is empty or not a string", () => {
    for (const bad of ["", "   ", undefined, 3]) {
      expect(() => updateSubmit(kind, {}, bad, true)).toThrow(/command must be a non-empty string/);
    }
  });

  test("refuses an enabled flag that is not a boolean", () => {
    expect(() => updateSubmit(kind, {}, LANE, "yes")).toThrow(/enabled must be a boolean/);
  });
});

describe("updateSubmit on a shared matcher group", () => {
  test.each([
    ["claude", "UserPromptSubmit"],
    ["codex", "UserPromptSubmit"],
    ["grok", "UserPromptSubmit"],
    ["gemini", "BeforeAgent"],
  ])("%s keeps the group and its other handler", (kind, event) => {
    const mine = { type: "command", command: LANE, timeout: 3 };
    const theirs = { type: "command", command: OTHER };
    const config = { hooks: { [event]: [{ matcher: "*", hooks: [theirs, mine] }, { hooks: [mine] }], Stop: [] } };
    expect(updateSubmit(kind, config, LANE, true)).toEqual(config);
    expect(updateSubmit(kind, config, LANE, false)).toEqual({
      hooks: { [event]: [{ matcher: "*", hooks: [theirs] }], Stop: [] },
    });
  });

  test("a hook that is not a shell command is not Lane's, whatever its command field says", () => {
    const config = { hooks: { UserPromptSubmit: [{ hooks: [{ type: "http", url: "http://127.0.0.1:1", command: LANE }] }] } };
    expect(updateSubmit("grok", config, LANE, false)).toEqual(config);
  });

  test("the same command under another event is left alone", () => {
    const config = { hooks: { Stop: [{ hooks: [{ type: "command", command: LANE }] }] } };
    expect(updateSubmit("claude", config, LANE, false)).toEqual(config);
    expect(updateSubmit("claude", updateSubmit("claude", config, LANE, true), LANE, false)).toEqual(config);
  });

  test("groups that were already empty stay", () => {
    const config = { hooks: { UserPromptSubmit: [{ hooks: [] }, { hooks: [{ type: "command", command: LANE }] }] } };
    expect(updateSubmit("codex", config, LANE, false)).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [] }] } });
  });
});

describe("updateSubmit for copilot", () => {
  test.each([
    ["a bash-only hook", { type: "command", bash: LANE }],
    ["a powershell-only hook", { powershell: LANE, timeoutSec: 5 }],
    ["a cross-platform command hook", { type: "command", command: LANE }],
  ])("recognizes %s as Lane's", (_name, entry) => {
    const config = { version: 1, hooks: { userPromptSubmitted: [entry] } };
    expect(updateSubmit("copilot", config, LANE, true)).toEqual(config);
    expect(updateSubmit("copilot", config, LANE, false)).toEqual({ version: 1, hooks: {} });
  });

  test("a hook that starts a program directly is not Lane's", () => {
    const config = { version: 1, hooks: { userPromptSubmitted: [{ exec: LANE, command: LANE }, { type: "http", bash: LANE }] } };
    expect(updateSubmit("copilot", config, LANE, false)).toEqual(config);
  });

  test("the same command under another event is left alone", () => {
    const config = { version: 1, hooks: { sessionStart: [{ type: "command", bash: LANE }] } };
    expect(updateSubmit("copilot", config, LANE, false)).toEqual(config);
  });
});

describe("updateSubmit for kiro-cli", () => {
  test("recognizes the CLI 2.x trigger spelling", () => {
    const config = { version: "v1", hooks: [{ name: "x", trigger: "userPromptSubmit", action: { type: "command", command: LANE } }] };
    expect(updateSubmit("kiro-cli", config, LANE, true)).toEqual(config);
    expect(updateSubmit("kiro-cli", config, LANE, false)).toEqual({ version: "v1", hooks: [] });
  });

  test("the same command on another trigger or as an agent prompt is left alone", () => {
    const config = {
      version: "v1",
      hooks: [
        { name: "stop", trigger: "Stop", action: { type: "command", command: LANE } },
        { name: "say", trigger: "UserPromptSubmit", action: { type: "agent", prompt: LANE, command: LANE } },
        { name: "odd", trigger: "UserPromptSubmit" },
      ],
    };
    expect(updateSubmit("kiro-cli", config, LANE, false)).toEqual(config);
  });
});

describe("updateSubmit refuses a malformed file", () => {
  test.each([
    ["claude", { hooks: [] }, /claude .*hooks must be an object/],
    ["claude", { hooks: "none" }, /hooks must be an object/],
    ["codex", { hooks: { UserPromptSubmit: {} } }, /hooks\.UserPromptSubmit must be an array/],
    ["codex", { hooks: { UserPromptSubmit: ["lane"] } }, /hooks\.UserPromptSubmit\[0\] must be an object/],
    ["grok", { hooks: { UserPromptSubmit: [{ command: LANE }] } }, /hooks\.UserPromptSubmit\[0\]\.hooks must be an array/],
    ["grok", { hooks: { UserPromptSubmit: [{ hooks: [] }, { hooks: [null] }] } }, /hooks\.UserPromptSubmit\[1\]\.hooks\[0\] must be an object/],
    ["gemini", { hooks: { BeforeAgent: "audit" } }, /hooks\.BeforeAgent must be an array/],
    ["copilot", { version: 2, hooks: {} }, /version must be 1/],
    ["copilot", { version: "1" }, /version must be 1/],
    ["copilot", { version: 1, hooks: [] }, /hooks must be an object/],
    ["copilot", { version: 1, hooks: { userPromptSubmitted: {} } }, /hooks\.userPromptSubmitted must be an array/],
    ["copilot", { version: 1, hooks: { userPromptSubmitted: [LANE] } }, /hooks\.userPromptSubmitted\[0\] must be an object/],
    ["kiro-cli", { version: 1, hooks: [] }, /version must be "v1"/],
    ["kiro-cli", { version: "v1", hooks: {} }, /hooks must be an array/],
    ["kiro-cli", { version: "v1", hooks: [[]] }, /hooks\[0\] must be an object/],
  ])("%s: %j", (kind, config, message) => {
    expect(() => updateSubmit(kind, config, LANE, true)).toThrow(message);
    expect(() => updateSubmit(kind, config, LANE, false)).toThrow(message);
  });

  test("a mistake under another event is not this module's to refuse", () => {
    const config = { hooks: { PreToolUse: "broken", UserPromptSubmit: [] } };
    expect(updateSubmit("claude", config, LANE, true).hooks.PreToolUse).toBe("broken");
  });

  test.each(["vibe", "muse", "constructor"])("%s has no JSON prompt hook to update", kind => {
    expect(() => updateSubmit(kind, {}, LANE, true)).toThrow(`${kind} has no JSON prompt hook`);
  });
});

describe("a hook file on disk", () => {
  /** @type {string} */
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lane-prompt-submit-test-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** Does what the caller does: read the file, update it, write it back. @param {string} kind @param {boolean} enabled */
  function apply(kind, enabled) {
    const file = /** @type {string} */ (submitPath(kind, { home, env: {} }));
    let config = {};
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(updateSubmit(kind, config, LANE, enabled), null, 2)}\n`);
    return JSON.parse(readFileSync(file, "utf8"));
  }

  test.each(KINDS)("%s: a missing file gains the hook and loses it again", kind => {
    expect(apply(kind, true)).toEqual(ONLY_LANE[kind]);
    expect(apply(kind, true)).toEqual(ONLY_LANE[kind]);
    const emptied = { claude: {}, codex: {}, grok: {}, gemini: {}, copilot: { version: 1, hooks: {} }, "kiro-cli": { version: "v1", hooks: [] } };
    expect(apply(kind, false)).toEqual(emptied[kind]);
  });

  test.each(KINDS)("%s: a file the user wrote survives a round trip byte for byte", kind => {
    const file = /** @type {string} */ (submitPath(kind, { home, env: {} }));
    const text = `${JSON.stringify(USER_CONFIG[kind], null, 2)}\n`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    apply(kind, true);
    expect(readFileSync(file, "utf8")).not.toBe(text);
    apply(kind, false);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  test("the six files do not collide in one home directory", () => {
    const files = KINDS.map(kind => submitPath(kind, { home, env: {} }));
    expect(new Set(files).size).toBe(KINDS.length);
  });
});
