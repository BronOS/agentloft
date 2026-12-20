// Claude Code as agentloft starts it: the command lines, the hooks it is given, what a hook means, and what its
// --help says. Pure: the plugin's side (backend/main.ts) runs the CLI and keeps the store.

import type { AgentChoice, AgentModel, HookAnswer, LatestReply, LaunchInput } from "agentloft:plugin";

/** Every flag a launch or a resume may use: the version gate finds each in --help before one is passed. */
export const CLAUDE_FLAGS = [
  "--session-id",
  "--settings",
  "--plugin-dir",
  "--model",
  "--effort",
  "--resume",
  "--restricted",
  "--strict-mcp-config",
  "--tools",
];

/**
 * Isolated: only managed settings and ours (--restricted), no MCP server of the person's, read-only tools. Never
 * --safe-mode: it turns hooks off, and the agent would never be seen waiting.
 */
export const ISOLATED_FLAGS = ["--restricted", "--strict-mcp-config", "--tools"];
const ISOLATED_TOOLS = "Read,Grep,Glob";

/** Claude Code scrubs secrets from its tools' environment; the agent's token must reach aloft. */
export const SCRUB_OFF: Readonly<Record<string, string>> = { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" };

/** The model aliases Claude Code takes, as of 2026-12-20; "Default" (the CLI's own) comes first from core. */
export const MODELS: readonly AgentModel[] = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
];

/** The hooks agentloft gives Claude: every event the status map reads. A hook ends within 5 s. */
const EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Elicitation",
  "Stop",
  "StopFailure",
  "Interrupt",
];
const HOOK_TIMEOUT_S = 5;
/** The tools whose PreToolUse opens a dialog for the person. */
const DIALOG_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** A word the shell reads as itself. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/** The JSON passed with --settings: one command hook per event, on every tool for the tool events. */
export function hookSettings(hook: readonly string[]): unknown {
  const base = hook.map(shellQuote).join(" ");
  const hooks: Record<string, unknown[]> = {};
  for (const event of EVENTS) {
    const group: Record<string, unknown> = {
      hooks: [{ type: "command", command: base + " " + event, timeout: HOOK_TIMEOUT_S }],
    };
    if (event.endsWith("ToolUse")) group.matcher = "*";
    hooks[event] = [group];
  }
  return { hooks };
}

/** A choice that cannot be read as a flag. */
const plain = (
  s: string | undefined,
) => (s !== undefined && /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/.test(s) ? s : undefined);

/**
 * The command line: a new session with "session" as its id, or, with "resume", that session again (never a model
 * or an effort). The program is the name in the manifest's run list.
 */
export function argvFor(input: LaunchInput, session: string, resume: string | null): string[] {
  const argv = ["claude"];
  if (resume === null) argv.push("--session-id", session);
  else argv.push("--resume", resume);
  argv.push("--settings", JSON.stringify(hookSettings(input.hook)));
  if (input.isolated) argv.push("--restricted", "--strict-mcp-config", "--tools", ISOLATED_TOOLS);
  else if (input.skills) argv.push("--plugin-dir", input.skills);
  if (resume === null) {
    const model = plain(input.model);
    if (model && model !== "default") argv.push("--model", model);
    const effort = plain(input.effort);
    if (effort && effort !== "default") argv.push("--effort", effort);
  }
  return argv;
}

/** The flags a command line passes, for the version gate. */
export function flagsOf(argv: readonly string[]): string[] {
  return argv.filter((a, i) => a.startsWith("--") && argv[i - 1] !== "--settings");
}

type Payload = Record<string, unknown>;
const obj = (p: unknown): Payload => (p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Payload) : {});

/** What a hook means. A subagent's event (it carries agent_id) says nothing about the agent, except a question
 * only the person can answer: a permission request, an elicitation or AskUserQuestion. */
export function statusOf(event: string, payload: unknown): HookAnswer {
  const p = obj(payload);
  if (typeof p.agent_id === "string" && p.agent_id !== "") {
    const asks = event === "PermissionRequest" || event === "Elicitation" ||
      (event === "PreToolUse" && p.tool_name === "AskUserQuestion");
    return asks ? { status: "needsYou" } : {};
  }
  switch (event) {
    case "SessionStart": {
      const sessionId = typeof p.session_id === "string" ? p.session_id : undefined;
      // A compaction starts the session again, also inside a turn (auto-compaction): the status stays as it was.
      if (p.source === "compact") return sessionId === undefined ? {} : { sessionId };
      return sessionId === undefined ? { status: "waiting" } : { status: "waiting", sessionId };
    }
    case "UserPromptSubmit":
    case "PostToolUse":
      return { status: "busy" };
    case "PreToolUse":
      return { status: DIALOG_TOOLS.has(String(p.tool_name)) ? "needsYou" : "busy" };
    case "PermissionRequest":
    case "Elicitation":
      return { status: "needsYou" };
    case "Stop":
    case "StopFailure":
    case "Interrupt":
      return { status: "waiting" };
    default:
      return {};
  }
}

export const REPLY_BYTES = 256 * 1024;

/** The text cut to 256 KiB of UTF-8, never inside a character. */
export function cutReply(text: string): string {
  const buf = new Uint8Array(REPLY_BYTES);
  const { read } = new TextEncoder().encodeInto(text, buf);
  return read >= text.length ? text : text.slice(0, read);
}

/** The latest reply, from Stop's last_assistant_message only: never read from the transcript. */
export function replyOf(event: string, payload: unknown, at: string, turnId: string): LatestReply | null {
  if (event !== "Stop") return null;
  const p = obj(payload);
  if (typeof p.agent_id === "string" && p.agent_id !== "") return null;
  const text = p.last_assistant_message;
  if (typeof text !== "string" || text === "") return null;
  return { markdown: cutReply(text), at, turnId };
}

/** Whether --help lists the flag itself (not a longer one starting with it). */
function hasFlag(help: string, flag: string): boolean {
  const esc = flag.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\w-])" + esc + "(?![\\w-])").test(help);
}

/** The flags --help does not list. */
export function missingFlags(help: string, flags: readonly string[]): string[] {
  return flags.filter((f) => !hasFlag(help, f));
}

/** The efforts --effort takes, from its line in --help: "(low, medium, high)" or "choices: ...". */
export function effortsOf(help: string): AgentChoice[] {
  const m = help.match(/--effort\b[^\n]*(?:\n(?![ \t]*-)[^\n]*)*/);
  if (!m) return [];
  const text = m[0];
  const list = text.match(/choices:\s*([^)\n]*)/i)?.[1] ?? text.match(/\(([^)]*)\)/)?.[1];
  if (!list) return [];
  const ids = [...list.matchAll(/[a-z][a-z0-9-]*/g)].map((x) => x[0]);
  return [...new Set(ids)].map((id) => ({
    id,
    label: id === "xhigh" ? "Extra high" : id[0].toUpperCase() + id.slice(1),
  }));
}

/** The store key of one CLI's --help facts: its path and its --version, so an update is read again. */
export async function gateKey(path: string, version: string): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([path, version]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return "gate:" + Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}
