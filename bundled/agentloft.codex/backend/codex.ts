// Codex as agentloft starts it: the command lines, the files of its private home (our hooks and their trust), what a
// hook means, and what its --help says. Pure: the plugin's side (backend/main.ts) runs the CLI and keeps the store.

import type { AgentChoice, AgentModel, HomeFile, HookAnswer, LatestReply, LaunchInput } from "agentloft:plugin";

/**
 * What the version gate finds in --help before a launch: the flags, and the values agentloft passes to two of them
 * ("flag value": both the flag and the value must be listed).
 */
export const CODEX_FLAGS = [
  "--no-daemon",
  "--model",
  "--config",
  "--sandbox",
  "--ask-for-approval",
  "--sandbox read-only",
  "--ask-for-approval on-request",
];
/** What "codex resume --help" must list. */
export const RESUME_FLAGS = [
  "--no-daemon",
  "--sandbox",
  "--ask-for-approval",
  "--sandbox read-only",
  "--ask-for-approval on-request",
];

/** Isolated: read-only, and Codex asks before anything else. Never "untrusted" (retired) or "never". */
const ISOLATED = ["--sandbox", "read-only", "--ask-for-approval", "on-request"];

/** The hooks agentloft gives Codex: every event the status map reads. A hook ends within 5 s, or 3 where Codex clamps. */
const EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
];
const HOOK_TIMEOUT_S = 5;
/** The events whose hook timeout Codex clamps to 3 s (it warns when a hooks.json asks for more). */
const CLAMPED = new Set(["Interrupt", "SessionEnd"]);
const SHORT_TIMEOUT_S = 3;

/** The efforts Codex's model_reasoning_effort takes, as of 2026-12-20, when the model list names none. */
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

/** An effort's words: its id capitalized, and "xhigh" as "Extra high". */
const label = (id: string) => (id === "xhigh" ? "Extra high" : id[0].toUpperCase() + id.slice(1));

/** A word the shell reads as itself. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/** A choice that cannot be read as a flag or break a -c value. */
const plain = (
  s: string | undefined,
) => (s !== undefined && /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/.test(s) ? s : undefined);

/**
 * The command line: a new session, or, with "resume", that session again (never a model or an effort). Always
 * --no-daemon, so the tools and hooks run in the agent's own terminal. The program is the name in the run list.
 */
export function argvFor(input: LaunchInput, resume: string | null): string[] {
  const argv = resume === null ? ["codex", "--no-daemon"] : ["codex", "resume", "--no-daemon"];
  if (resume === null) {
    const model = plain(input.model);
    if (model && model !== "default") argv.push("--model", model);
    const effort = plain(input.effort);
    if (effort && effort !== "default") argv.push("--config", "model_reasoning_effort=" + effort);
  }
  if (input.isolated) argv.push(...ISOLATED);
  if (resume !== null) argv.push(resume);
  return argv;
}

/** What the version gate needs from --help for this command line. */
export function flagsOf(argv: readonly string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (!a.startsWith("--")) return;
    out.push(a);
    if ((a === "--sandbox" || a === "--ask-for-approval") && argv[i + 1]) out.push(a + " " + argv[i + 1]);
  });
  return out;
}

/** hooks.json for the home: one command hook per event, the event's name appended to aloft's command line. */
export function hooksJson(hook: readonly string[]): string {
  const base = hook.map(shellQuote).join(" ");
  const hooks: Record<string, unknown[]> = {};
  for (const event of EVENTS) {
    const timeout = CLAMPED.has(event) ? SHORT_TIMEOUT_S : HOOK_TIMEOUT_S;
    hooks[event] = [{ hooks: [{ type: "command", command: base + " " + event, timeout }] }];
  }
  return JSON.stringify({ hooks }, null, 2) + "\n";
}

const snake = (event: string) => event.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();

/** Codex's trust key of a hook in this home's hooks.json: the home's own path, so it trusts only this home's hooks. */
export function eventKey(home: string, event: string): string {
  return home + "/hooks.json:" + snake(event) + ":0:0";
}

/** A TOML basic string. */
function tomlStr(s: string): string {
  const esc = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(
    /\t/g,
    "\\t",
  );
  return '"' + esc + '"';
}

/**
 * The hash Codex trusts a hook by, from the hook's definition alone (as Codex 0.179.0 computes it, checked against its
 * hooks/list): SHA-256 of compact JSON with every object's keys sorted, over {event_name, matcher, hooks: [handler]},
 * where the event name is snake case, the matcher is left out when there is none, and the handler is the one hook as
 * Codex reads it: its timeout filled in and clamped, async written. Neither the file's path nor the hook's place in it
 * counts, so one hooks.json gives the same hashes in every home.
 */
export async function trustHash(doc: unknown, event: string): Promise<string> {
  const group = (doc as { hooks: Record<string, { matcher?: unknown; hooks: Record<string, unknown>[] }[]> })
    .hooks[event][0];
  const h = group.hooks[0];
  const handler: Record<string, unknown> = {
    type: "command",
    command: h.command,
    timeout: codexTimeout(event, h.timeout),
    async: h.async === true,
  };
  if (typeof h.statusMessage === "string") handler.statusMessage = h.statusMessage;
  const identity: Record<string, unknown> = { event_name: snake(event), hooks: [handler] };
  if (typeof group.matcher === "string") identity.matcher = group.matcher;
  const data = new TextEncoder().encode(JSON.stringify(sorted(identity)));
  return "sha256:" + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

/** Codex's timeout for a hook: 600 s when none is given, at least 1, and at most 3 for the events it clamps. */
function codexTimeout(event: string, t: unknown): number {
  const s = Math.max(1, typeof t === "number" && Number.isFinite(t) ? Math.floor(t) : 600);
  return CLAMPED.has(event) ? Math.min(s, SHORT_TIMEOUT_S) : s;
}

function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Codex's own rule that lets its agent run `aloft room ...` without asking, outside the sandbox that keeps it from the
 * daemon's socket. Only that command: `aloft agent` and `aloft browser` start programs and open addresses, which Codex
 * asks about. `scripts/check-agent-clis` checks this line against the real CLI.
 */
export const ROOM_RULE = 'prefix_rule(pattern=["aloft", "room"], decision="allow", justification="agentloft rooms")\n';

/**
 * The home's files: hooks.json, one trust table a hook, which core merges into the copied config.toml (or makes
 * it, when isolated), and the rule for rooms, never for an isolated agent. No project trust, no token.
 */
export async function homeFiles(input: LaunchInput): Promise<HomeFile[]> {
  if (!input.home) return [];
  const hooks = hooksJson(input.hook);
  const doc = JSON.parse(hooks);
  const tables: string[] = [];
  for (const event of EVENTS) {
    tables.push(
      "[hooks.state." + tomlStr(eventKey(input.home, event)) + "]\ntrusted_hash = " +
        tomlStr(await trustHash(doc, event)),
    );
  }
  const files = [{ name: "hooks.json", text: hooks }, { name: "config.toml", text: tables.join("\n\n") + "\n" }];
  if (!input.isolated) files.push({ name: "rules/agentloft.rules", text: ROOM_RULE });
  return files;
}

type Payload = Record<string, unknown>;
const obj = (p: unknown): Payload => (p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Payload) : {});

/** What a hook means. A subagent's event (it carries agent_id) says nothing about the agent, except a permission
 * request: only the person can answer it. */
export function statusOf(event: string, payload: unknown): HookAnswer {
  const p = obj(payload);
  if (typeof p.agent_id === "string" && p.agent_id !== "") {
    return event === "PermissionRequest" ? { status: "needsYou" } : {};
  }
  switch (event) {
    // Codex runs it with the first prompt, right before that prompt's UserPromptSubmit (at launch and at resume
    // alike): it only names the session. A waiting from it would end core's own busy after the first text went in.
    case "SessionStart":
      return typeof p.session_id === "string" ? { sessionId: p.session_id } : {};
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
      return { status: "busy" };
    case "PermissionRequest":
      return { status: "needsYou" };
    case "Stop":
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

/** The latest reply, from Stop's last_assistant_message only: never read from the rollout file. */
export function replyOf(event: string, payload: unknown, at: string, turnId: string): LatestReply | null {
  if (event !== "Stop") return null;
  const p = obj(payload);
  if (typeof p.agent_id === "string" && p.agent_id !== "") return null;
  const text = p.last_assistant_message;
  if (typeof text !== "string" || text === "") return null;
  return { markdown: cutReply(text), at, turnId: typeof p.turn_id === "string" ? p.turn_id : turnId };
}

function hasWord(help: string, word: string): boolean {
  const esc = word.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\w-])" + esc + "(?![\\w-])").test(help);
}

/** What --help does not list: a flag, or a flag's value ("flag value"). */
export function missingFlags(help: string, flags: readonly string[]): string[] {
  return flags.filter((f) => f.split(" ").some((w) => !hasWord(help, w)));
}

/** The models "codex debug models" lists (not the hidden ones), each with its efforts when it names them. */
export function modelsOf(out: string): AgentModel[] {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return [];
  }
  const items = Array.isArray(data) ? data : obj(data).models;
  if (!Array.isArray(items)) return [];
  const models: AgentModel[] = [];
  for (const m of items.map(obj)) {
    if (typeof m.slug !== "string" || !plain(m.slug) || m.visibility === "hide") continue;
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts = levels
      .map((l) => (typeof l === "string" ? l : obj(l).effort))
      .filter((e): e is string => typeof e === "string" && !!plain(e))
      .map((id) => ({ id, label: label(id) }));
    const name = typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug;
    models.push(efforts.length ? { id: m.slug, label: name, efforts } : { id: m.slug, label: name });
  }
  return models;
}

/** The efforts any model takes, when its own list names none. */
export function effortsOf(): AgentChoice[] {
  return EFFORTS.map((id) => ({ id, label: label(id) }));
}

/** The store key of one CLI's --help facts: its path and its --version, so an update is read again. */
export async function gateKey(path: string, version: string): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([path, version]));
  return "gate:" + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
