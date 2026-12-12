import { describe, expect, test } from "bun:test";

import { AGY_EVENT, AGY_HOOK_NAME, agyPath, updateAgy } from "../scripts/lib/prompt-hooks/antigravity.mjs";

const COMMAND = "'/opt/lane/node' '/opt/lane/record-prompt.mjs' agy";
const OTHER_COMMAND = "'/opt/lane-old/node' '/opt/lane-old/record-prompt.mjs' agy";

/** A hooks file a user wrote by hand, in the shape agy's documentation shows. */
function userConfig() {
  return {
    "my-linter-hook": {
      PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./scripts/lint.sh", timeout: 10 }] }],
    },
    "safety-gate": { enabled: false, PreToolUse: [{ matcher: "run_command", hooks: [{ command: "./scripts/safety-check.sh" }] }] },
    reminder: { PreInvocation: [{ type: "command", command: "./scripts/reminder.sh" }] },
  };
}

describe("agyPath", () => {
  test("names the user-wide hooks file under the given home", () => {
    expect(agyPath({ home: "/home/synthetic", env: {} })).toBe("/home/synthetic/.gemini/config/hooks.json");
  });

  test("uses Windows separators for a Windows home", () => {
    expect(agyPath({ home: "C:\\Users\\synthetic", env: {} })).toBe("C:\\Users\\synthetic\\.gemini\\config\\hooks.json");
  });

  test("falls back to the environment's home when none is given", () => {
    expect(agyPath({ env: { HOME: "/home/from-env" } })).toBe("/home/from-env/.gemini/config/hooks.json");
    expect(agyPath({ env: { USERPROFILE: "C:\\Users\\from-env" } })).toBe("C:\\Users\\from-env\\.gemini\\config\\hooks.json");
  });

  test("prefers the given home over the environment", () => {
    expect(agyPath({ home: "/home/given", env: { HOME: "/home/from-env" } })).toBe("/home/given/.gemini/config/hooks.json");
  });

  test("refuses a missing or relative home", () => {
    expect(() => agyPath({ env: {} })).toThrow(/absolute path/);
    expect(() => agyPath({ home: "relative/home", env: {} })).toThrow(/absolute path/);
  });
});

describe("updateAgy enabling", () => {
  test("adds a PreInvocation command handler to a missing file's empty config", () => {
    expect(updateAgy({}, COMMAND, true)).toEqual({
      [AGY_HOOK_NAME]: { [AGY_EVENT]: [{ type: "command", command: COMMAND, timeout: 10 }] },
    });
    expect(AGY_EVENT).toBe("PreInvocation");
  });

  test("keeps every other hook exactly as the user wrote it", () => {
    const next = updateAgy(userConfig(), COMMAND, true);
    const { [AGY_HOOK_NAME]: lane, ...others } = next;
    expect(others).toEqual(userConfig());
    expect(lane[AGY_EVENT]).toHaveLength(1);
    expect(Object.keys(next)).toEqual([...Object.keys(userConfig()), AGY_HOOK_NAME]);
  });

  test("changes nothing when run a second time", () => {
    const once = updateAgy(userConfig(), COMMAND, true);
    expect(updateAgy(once, COMMAND, true)).toEqual(once);
  });

  test("does not modify the config it was given", () => {
    const config = userConfig();
    updateAgy(config, COMMAND, true);
    expect(config).toEqual(userConfig());
    const enabled = updateAgy(config, COMMAND, true);
    const snapshot = structuredClone(enabled);
    updateAgy(enabled, COMMAND, false);
    expect(enabled).toEqual(snapshot);
  });

  test("keeps handlers and events a user added to Lane's definition", () => {
    const config = {
      [AGY_HOOK_NAME]: {
        Stop: [{ command: "./notify.sh" }],
        PreInvocation: [{ type: "command", command: "./mine.sh" }],
      },
    };
    expect(updateAgy(config, COMMAND, true)).toEqual({
      [AGY_HOOK_NAME]: {
        Stop: [{ command: "./notify.sh" }],
        PreInvocation: [{ type: "command", command: "./mine.sh" }, { type: "command", command: COMMAND, timeout: 10 }],
      },
    });
  });

  test("recognizes its handler when a user changed the timeout or dropped the type", () => {
    const config = { [AGY_HOOK_NAME]: { PreInvocation: [{ command: COMMAND, timeout: 3 }] } };
    expect(updateAgy(config, COMMAND, true)).toEqual(config);
  });

  test("switches a disabled Lane definition back on", () => {
    const config = { [AGY_HOOK_NAME]: { enabled: false, PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] } };
    expect(updateAgy(config, COMMAND, true)).toEqual({
      [AGY_HOOK_NAME]: { PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] },
    });
  });

  test("fills in a Lane definition that is null", () => {
    expect(updateAgy({ [AGY_HOOK_NAME]: null }, COMMAND, true)).toEqual({
      [AGY_HOOK_NAME]: { PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] },
    });
  });
});

describe("updateAgy disabling", () => {
  test("restores the user's config after an enable", () => {
    expect(updateAgy(updateAgy(userConfig(), COMMAND, true), COMMAND, false)).toEqual(userConfig());
  });

  test("returns an empty config when Lane's hook was the only one", () => {
    expect(updateAgy(updateAgy({}, COMMAND, true), COMMAND, false)).toEqual({});
  });

  test("changes nothing when the hook is not installed", () => {
    expect(updateAgy({}, COMMAND, false)).toEqual({});
    expect(updateAgy(userConfig(), COMMAND, false)).toEqual(userConfig());
  });

  test("removes only the handler with exactly Lane's command", () => {
    const config = {
      ...userConfig(),
      reminder: { PreInvocation: [{ type: "command", command: COMMAND }] },
      [AGY_HOOK_NAME]: {
        PreInvocation: [
          { type: "command", command: OTHER_COMMAND, timeout: 10 },
          { type: "command", command: COMMAND, timeout: 10 },
          { type: "command", command: `${COMMAND} --verbose` },
        ],
      },
    };
    const next = updateAgy(config, COMMAND, false);
    expect(next[AGY_HOOK_NAME]).toEqual({
      PreInvocation: [
        { type: "command", command: OTHER_COMMAND, timeout: 10 },
        { type: "command", command: `${COMMAND} --verbose` },
      ],
    });
    expect(next.reminder).toEqual({ PreInvocation: [{ type: "command", command: COMMAND }] });
  });

  test("keeps Lane's definition while a user's other event is still in it", () => {
    const config = {
      [AGY_HOOK_NAME]: { Stop: [{ command: "./notify.sh" }], PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] },
    };
    expect(updateAgy(config, COMMAND, false)).toEqual({ [AGY_HOOK_NAME]: { Stop: [{ command: "./notify.sh" }] } });
  });

  test("drops a definition left with only its enabled flag", () => {
    const config = { [AGY_HOOK_NAME]: { enabled: true, PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] } };
    expect(updateAgy(config, COMMAND, false)).toEqual({});
  });

  test("leaves a definition of the same name alone when it holds no Lane handler", () => {
    const config = { [AGY_HOOK_NAME]: { enabled: false, PreInvocation: [{ type: "command", command: "./mine.sh" }] } };
    expect(updateAgy(config, COMMAND, false)).toEqual(config);
  });
});

describe("updateAgy refusing", () => {
  const lane = { [AGY_HOOK_NAME]: { PreInvocation: [{ type: "command", command: COMMAND, timeout: 10 }] } };

  test.each([
    ["an array", []],
    ["null", null],
    ["a string", "{}"],
    ["a number", 5],
    ["nothing", undefined],
  ])("refuses a config that is %s", (_label, config) => {
    expect(() => updateAgy(config, COMMAND, true)).toThrow(/JSON object/);
    expect(() => updateAgy(config, COMMAND, false)).toThrow(/JSON object/);
  });

  // Each of these makes agy 1.5.30 drop the whole file, so Lane's hook would never run.
  test.each([
    ["a hook that is a number", { bad: 5 }, /"bad" must be an object/],
    ["a hook that is an array", { bad: [] }, /"bad" must be an object/],
    ["an enabled flag that is a string", { bad: { enabled: "yes" } }, /"bad" has an "enabled"/],
    ["an event that is a string", { bad: { PreInvocation: "nope" } }, /"bad" must list PreInvocation handlers/],
    ["an event that is an object", { bad: { PostToolUse: {} } }, /"bad" must list PostToolUse handlers/],
    ["a handler that is a string", { bad: { Stop: ["./stop.sh"] } }, /"bad" must list Stop handlers/],
    ["a Lane definition that is a string", { [AGY_HOOK_NAME]: COMMAND }, /must be an object/],
    ["a Lane event that is an object", { [AGY_HOOK_NAME]: { PreInvocation: { command: COMMAND } } }, /must list PreInvocation handlers/],
  ])("refuses %s", (_label, broken, message) => {
    expect(() => updateAgy({ ...lane, ...broken }, COMMAND, true)).toThrow(message);
    expect(() => updateAgy({ ...lane, ...broken }, COMMAND, false)).toThrow(message);
  });

  test("accepts the nulls and unknown keys that agy accepts", () => {
    const config = { off: null, odd: { Stop: [null], enabled: null, PreToolUse: null, Bogus: "ignored by agy" } };
    const next = updateAgy(config, COMMAND, true);
    expect(next.off).toBeNull();
    expect(next.odd).toEqual(config.odd);
    expect(updateAgy(next, COMMAND, false)).toEqual(config);
  });

  test.each([
    ["empty", ""],
    ["blank", "  "],
    ["not a string", 7],
    ["missing", undefined],
  ])("refuses a command that is %s", (_label, command) => {
    expect(() => updateAgy({}, command, true)).toThrow(/command/);
    expect(() => updateAgy({}, command, false)).toThrow(/command/);
  });
});
