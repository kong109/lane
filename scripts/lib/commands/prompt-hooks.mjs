import { KNOWN_AGENT_KINDS } from "../agents.mjs";
import { UsageError } from "../cli.mjs";

/** @type {import("../types.mjs").Command} */
export const command = {
  name: "prompt-hooks",
  aliases: [],
  summary: "Install, check or remove local prompt history hooks for the dashboard.",
  flags: [
    { long: "json", summary: "Print per-agent results as JSON" },
    { long: "dry-run", summary: "Show proposed changes without writing files" },
  ],
  positionals: [{ name: "action", required: false }, { name: "agents", required: false, variadic: true }],
  subcommands: [],
  async run(context, args) {
    const action = String(args.action ?? "status");
    if (!["install", "status", "remove"].includes(action)) throw new UsageError("Expected install, status or remove");
    const selected = Array.isArray(args.agents) ? [...new Set(args.agents)] : [];
    for (const kind of selected) {
      if (!KNOWN_AGENT_KINDS.includes(kind)) throw new UsageError("Unknown agent. Choose from " + KNOWN_AGENT_KINDS.join(", "));
    }
    const { configure } = await import("../prompt-hooks/install.mjs");
    const results = [];
    for (const kind of selected.length ? selected : KNOWN_AGENT_KINDS) {
      const result = await configure(context, kind, action, Boolean(args["dry-run"]));
      results.push({ kind, ...result });
    }
    if (args.json) context.stdout.write(JSON.stringify(results, null, 2) + "\n");
    else for (const { kind, status, note } of results) context.stdout.write(kind.padEnd(12) + status + (note ? "  " + note : "") + "\n");
    return results.some(r => r.status === "error" || (action === "install" && selected.length && r.status === "unavailable")) ? 1 : 0;
  },
};
