// The adapter's pure part: command lines, the status map, the reply, and what --help says. The hook payloads follow
// Claude Code's hook input (session_id, hook_event_name, tool_name, last_assistant_message, agent_id for a subagent).

import {
  argvFor,
  CLAUDE_FLAGS,
  cutReply,
  effortsOf,
  gateKey,
  hookSettings,
  ISOLATED_FLAGS,
  missingFlags,
  replyOf,
  SCRUB_OFF,
  shellQuote,
  statusOf,
} from "../backend/claude.ts";
import type { LaunchInput } from "agentloft:plugin";
import hookPayloads from "./fixtures/hook-payloads.json" with { type: "json" };

function eq(actual: unknown, expected: unknown, msg?: string): void {
  const a = Deno.inspect(actual, { depth: 10 });
  const e = Deno.inspect(expected, { depth: 10 });
  if (a !== e) throw new Error((msg ? msg + ": " : "") + "expected " + e + "\nactual   " + a);
}

const INPUT: LaunchInput = {
  project: "p1" as LaunchInput["project"],
  folder: "/work/app",
  terminal: 7 as LaunchInput["terminal"],
  isolated: false,
  hook: ["/opt/agentloft/aloft", "hook"],
};

const DANGEROUS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "bypassPermissions",
  "--permission-mode",
  "--safe-mode",
  "--add-dir",
  "--mcp-config",
];

Deno.test("argv_never_dangerous", () => {
  const variants: LaunchInput[] = [];
  for (const isolated of [false, true]) {
    for (const skills of [undefined, "/d/skills/ab12/agentloft"]) {
      for (const model of [undefined, "default", "opus", "--dangerously-skip-permissions"]) {
        for (const effort of [undefined, "high", "--safe-mode"]) {
          variants.push({ ...INPUT, isolated, skills, model, effort });
        }
      }
    }
  }
  for (const input of variants) {
    for (const argv of [argvFor(input, "s-1", null), argvFor(input, "s-1", "s-1")]) {
      const bad = argv.filter((a, i) => DANGEROUS.some((d) => a.includes(d)) && argv[i - 1] !== "--settings");
      eq(bad, [], JSON.stringify(input));
      eq(argv[0], "claude");
    }
  }
});

Deno.test("a model or an effort that looks like a flag is never passed", () => {
  const argv = argvFor({ ...INPUT, model: "--safe-mode", effort: "-x" }, "s-1", null);
  eq(argv.includes("--model") || argv.includes("--effort"), false);
});

Deno.test("a new session's command line", () => {
  const argv = argvFor({ ...INPUT, skills: "/d/skills/ab12/agentloft", model: "opus", effort: "high" }, "s-1", null);
  eq(argv.slice(0, 3), ["claude", "--session-id", "s-1"]);
  eq(argv[argv.indexOf("--plugin-dir") + 1], "/d/skills/ab12/agentloft", "the skill folder as core built it");
  eq(argv.slice(argv.indexOf("--model"), argv.indexOf("--model") + 2), ["--model", "opus"]);
  eq(argv.slice(argv.indexOf("--effort"), argv.indexOf("--effort") + 2), ["--effort", "high"]);
  eq(JSON.parse(argv[argv.indexOf("--settings") + 1]), hookSettings(INPUT.hook));
  eq(argvFor({ ...INPUT, model: "default" }, "s-1", null).includes("--model"), false, "default is the CLI's own");
});

Deno.test("a resume keeps its session, never a model, and keeps isolation", () => {
  const argv = argvFor({ ...INPUT, isolated: true, model: "opus", effort: "high" }, "s-9", "s-9");
  eq(argv.slice(0, 3), ["claude", "--resume", "s-9"]);
  eq(argv.includes("--session-id") || argv.includes("--model") || argv.includes("--effort"), false);
  for (const f of ["--restricted", "--strict-mcp-config", "--tools"]) eq(argv.includes(f), true, f);
});

Deno.test("isolated_flags", () => {
  const argv = argvFor({ ...INPUT, isolated: true, skills: "/d/skills/x" }, "s-1", null);
  const i = argv.indexOf("--tools");
  eq([argv.includes("--restricted"), argv.includes("--strict-mcp-config"), argv[i + 1]], [
    true,
    true,
    "Read,Grep,Glob",
  ]);
  eq(argv.includes("--settings"), true, "our hooks still run");
  eq(argv.includes("--safe-mode"), false, "safe mode turns hooks off");
  eq(argv.includes("--plugin-dir"), false, "no skills when isolated");
  eq(ISOLATED_FLAGS, ["--restricted", "--strict-mcp-config", "--tools"]);
});

Deno.test("scrub_off_so_the_token_reaches_aloft", () => {
  eq(SCRUB_OFF, { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" });
});

Deno.test("hook settings: every mapped event, 5 s, every tool", () => {
  const s = hookSettings(["/opt/a b/aloft", "hook"]) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]>;
  };
  eq(Object.keys(s.hooks).sort(), [
    "Elicitation",
    "Interrupt",
    "PermissionRequest",
    "PostToolUse",
    "PreToolUse",
    "SessionStart",
    "Stop",
    "StopFailure",
    "UserPromptSubmit",
  ]);
  for (const [event, groups] of Object.entries(s.hooks)) {
    eq(groups.length, 1);
    const h = groups[0].hooks[0];
    eq([h.type, h.timeout, h.command], ["command", 5, "'/opt/a b/aloft' hook " + event]);
    eq(groups[0].matcher, event.endsWith("ToolUse") ? "*" : undefined, event);
  }
});

Deno.test("shell quoting", () => {
  eq(shellQuote("/usr/bin/aloft"), "/usr/bin/aloft");
  eq(shellQuote("it's here"), "'it'\\''s here'");
  eq(shellQuote(""), "''");
  eq(shellQuote("$(rm -rf ~)"), "'$(rm -rf ~)'");
});

// the status map

const P = (event: string, extra: Record<string, unknown> = {}) => ({
  session_id: "0b5a2c1e-7f4e-4d4a-9b8e-2d6a3c1f0e9a",
  transcript_path: "/home/u/.claude/projects/x/0b5a.jsonl",
  cwd: "/work/app",
  hook_event_name: event,
  ...extra,
});

Deno.test("the status map", () => {
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ["SessionStart", { source: "startup" }, "waiting"],
    ["UserPromptSubmit", { prompt: "hi" }, "busy"],
    ["PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }, "busy"],
    ["PostToolUse", { tool_name: "Read" }, "busy"],
    ["PermissionRequest", { tool_name: "Bash" }, "needsYou"],
    ["Elicitation", {}, "needsYou"],
    ["Stop", { last_assistant_message: "done" }, "waiting"],
    ["StopFailure", {}, "waiting"],
    ["Interrupt", {}, "waiting"],
    ["Notification", { message: "x" }, undefined],
    ["SessionEnd", {}, undefined],
    ["SomethingNew", {}, undefined],
  ];
  for (const [event, extra, status] of cases) eq(statusOf(event, P(event, extra)).status, status, event);
});

Deno.test("dialog_tools_need_you", () => {
  for (const tool of ["AskUserQuestion", "ExitPlanMode"]) {
    eq(statusOf("PreToolUse", P("PreToolUse", { tool_name: tool })).status, "needsYou", tool);
    eq(statusOf("PostToolUse", P("PostToolUse", { tool_name: tool })).status, "busy", tool + " answered");
  }
});

Deno.test("a subagent's events are ignored", () => {
  for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SessionStart", "Notification"]) {
    eq(statusOf(event, P(event, { agent_id: "sub-1", tool_name: "Bash" })), {}, event);
  }
  eq(statusOf("PreToolUse", P("PreToolUse", { agent_id: "sub-1", tool_name: "ExitPlanMode" })), {}, "ExitPlanMode");
});

Deno.test("a subagent's question to the person needs you", () => {
  const sub = { agent_id: "sub-1" };
  eq(statusOf("PermissionRequest", P("PermissionRequest", { ...sub, tool_name: "Bash" })), { status: "needsYou" });
  eq(statusOf("Elicitation", P("Elicitation", sub)), { status: "needsYou" });
  eq(statusOf("PreToolUse", P("PreToolUse", { ...sub, tool_name: "AskUserQuestion" })), { status: "needsYou" });
});

Deno.test("a compaction's SessionStart changes no status", () => {
  eq(statusOf("SessionStart", P("SessionStart", { source: "compact" })), {
    sessionId: "0b5a2c1e-7f4e-4d4a-9b8e-2d6a3c1f0e9a",
  });
  eq(statusOf("SessionStart", { hook_event_name: "SessionStart", source: "compact" }), {});
  for (const source of ["startup", "resume", "clear"]) {
    eq(statusOf("SessionStart", P("SessionStart", { source })).status, "waiting", source);
  }
});

Deno.test("session_id_from_session_start", () => {
  eq(statusOf("SessionStart", P("SessionStart")).sessionId, "0b5a2c1e-7f4e-4d4a-9b8e-2d6a3c1f0e9a");
  eq(statusOf("Stop", P("Stop")).sessionId, undefined, "only SessionStart names the session");
  eq(statusOf("SessionStart", { hook_event_name: "SessionStart", session_id: 5 }).sessionId, undefined);
  eq(statusOf("SessionStart", undefined), { status: "waiting" });
});

Deno.test("latest_reply_from_stop_only", () => {
  const at = "2026-12-20T10:00:00.000Z";
  eq(replyOf("Stop", P("Stop", { last_assistant_message: "**done**" }), at, "t1"), {
    markdown: "**done**",
    at,
    turnId: "t1",
  });
  eq(replyOf("Stop", P("Stop"), at, "t1"), null, "no transcript fallback");
  eq(replyOf("Stop", P("Stop", { last_assistant_message: "" }), at, "t1"), null);
  eq(replyOf("SubagentStop", P("SubagentStop", { last_assistant_message: "x" }), at, "t1"), null);
  eq(replyOf("Stop", P("Stop", { last_assistant_message: "x", agent_id: "sub" }), at, "t1"), null);
});

Deno.test("a reply is cut at 256 KiB, never inside a character", () => {
  const long = "é".repeat(200 * 1024);
  const cut = cutReply(long);
  eq(new TextEncoder().encode(cut).length <= 256 * 1024, true);
  eq(cut.length, 128 * 1024);
  eq(cutReply("short"), "short");
});

// what --help says

const HELP = [
  "Usage: claude [options] [command] [prompt]",
  "Options:",
  "  --session-id <uuid>           Use a specific session ID",
  "  --settings <file-or-json>     Load additional settings",
  "  --plugin-dir <paths...>       Load plugins from directories",
  "  --model <model>               Model for the current session",
  "  --effort <level>              Effort level for the current session (low, medium, high, xhigh, max)",
  "  -r, --resume [value]          Resume a conversation by session ID",
  "  --restricted                  Load only managed settings and --settings",
  "  --strict-mcp-config           Only use MCP servers from --mcp-config",
  "  --tools <tools...>            Specify the available tools",
  "  --dangerously-skip-permissions  Bypass all permission checks",
].join("\n");

Deno.test("version_gate_reads_every_flag_from_help", () => {
  eq(missingFlags(HELP, CLAUDE_FLAGS), []);
  eq(missingFlags(HELP.replace("--session-id", "--session"), CLAUDE_FLAGS), ["--session-id"]);
  eq(missingFlags("  --session-idx   x", ["--session-id"]), ["--session-id"], "a longer flag is not it");
  eq(CLAUDE_FLAGS.includes("--dangerously-skip-permissions"), false);
});

Deno.test("efforts from --help", () => {
  eq(effortsOf(HELP).map((e) => e.id), ["low", "medium", "high", "xhigh", "max"]);
  eq(effortsOf(HELP).map((e) => e.label), ["Low", "Medium", "High", "Extra high", "Max"]);
  eq(effortsOf(HELP)[0], { id: "low", label: "Low" });
  eq(effortsOf('  --effort <level>  Effort level (choices: "low", "high")').map((e) => e.id), ["low", "high"]);
  eq(effortsOf("  --model <m>  x"), []);
});

Deno.test("version_cache_key_is_path_and_version", async () => {
  const a = await gateKey("/usr/local/bin/claude", "2.1.353 (Claude Code)");
  eq(a, await gateKey("/usr/local/bin/claude", "2.1.353 (Claude Code)"));
  eq(a === await gateKey("/opt/homebrew/bin/claude", "2.1.353 (Claude Code)"), false, "another path");
  eq(a === await gateKey("/usr/local/bin/claude", "2.1.354 (Claude Code)"), false, "another version");
  eq(a === await gateKey("/usr/local/bin/claude2.1.353", " (Claude Code)"), false, "the parts never run together");
  eq(/^gate:[0-9a-f]{64}$/.test(a), true, a);
});

// Recorded from the real Claude Code by the by-hand check: every hook payload of its sessions (a new one, a resume, a
// resume of a gone session, an isolated one), with the status each event means. The home folder's name is replaced.
Deno.test("recorded_hook_payloads_map_to_their_statuses", () => {
  for (const r of hookPayloads as { event: string; payload: Record<string, unknown>; status?: string }[]) {
    const got = statusOf(r.event, r.payload);
    eq(got.status, r.status, r.event);
    if (r.event === "SessionStart") eq(got.sessionId, r.payload.session_id, "SessionStart's session");
  }
  eq(hookPayloads.length > 20, true);
});
