// The Claude adapter's calls: what is installed (detect), the command lines (launch, resume), what a hook means
// (onHook), and the latest reply. The CLI is run only for detect and the version gate: which, --version, --help
// (once a path and version, kept in the store) and auth status.

import { AgentloftError } from "agentloft:plugin";
import type {
  AdapterLaunch,
  AgentAdapter,
  AgentChoice,
  Ctx,
  Detected,
  HookAnswer,
  HookInput,
  Json,
  LatestReply,
  LaunchInput,
  ReplyInput,
  ResumeInput,
} from "agentloft:plugin";
import {
  argvFor,
  CLAUDE_FLAGS,
  effortsOf,
  flagsOf,
  gateKey,
  missingFlags,
  MODELS,
  replyOf,
  statusOf,
} from "./claude.ts";

/** What --help said, for one path and version. */
type Facts = { version: string; missing: string[]; efforts: AgentChoice[] };
/** A kept reply: the session it came from, so a new session never shows the last one's. */
type Kept = { sessionId: string | null; reply: LatestReply };

const MAX_OUTPUT = 1024 * 1024;
const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** Whether "claude auth status" says signed in: its JSON's loggedIn, else its words; undefined when it cannot tell. */
export function signedInOf(_code: number | null, out: string): boolean | undefined {
  try {
    const j = JSON.parse(out);
    if (j && typeof j === "object" && typeof j.loggedIn === "boolean") return j.loggedIn;
  } catch {
    // not JSON: read the words
  }
  if (/\bnot (logged|signed) in\b/i.test(out)) return false;
  if (/\b(logged|signed) in\b/i.test(out)) return true;
  // A non-zero exit alone may be a usage error from a CLI without the subcommand: unknown, never signed out.
  return undefined;
}

export function claudeAdapter(ctxOf: () => Ctx): AgentAdapter {
  const run = async (args: string[]) => {
    const r = await ctxOf().processes.exec(["claude", ...args], { maxOutputBytes: MAX_OUTPUT });
    return { code: r.code, out: text(r.stdout) };
  };

  /** null: not installed. */
  async function facts(): Promise<Facts | null> {
    const ctx = ctxOf();
    const path = await ctx.processes.which("claude");
    if (!path) return null;
    const v = await run(["--version"]);
    const version = v.out.trim().split("\n")[0] ?? "";
    const key = await gateKey(path, version);
    const kept = await ctx.storage.app.get(key);
    if (kept) return { version, ...(kept.value as unknown as { missing: string[]; efforts: AgentChoice[] }) };
    const h = await run(["--help"]);
    const read = { missing: missingFlags(h.out, CLAUDE_FLAGS), efforts: effortsOf(h.out) };
    // Only a help text that was read whole is kept: a failed run is asked again next time.
    if (h.code === 0 && h.out.trim() !== "") await ctx.storage.app.set(key, read as unknown as Json);
    return { version, ...read };
  }

  async function need(): Promise<Facts> {
    const f = await facts();
    if (!f) throw new AgentloftError("failed", "Claude Code is not installed: claude is not on the login PATH");
    return f;
  }

  /** The version gate: a flag this command line passes that --help does not list refuses it, by name. */
  function gate(f: Facts, argv: string[]): void {
    const missing = flagsOf(argv).filter((flag) => f.missing.includes(flag));
    if (missing.length) {
      throw new AgentloftError(
        "failed",
        "Claude Code " + f.version + " has no " + missing.join(", ") + ": update it (claude update)",
        { reason: "versionGate" },
      );
    }
  }

  // Per terminal: whether the agent's own turn runs (undefined until a hook says), and the subagents whose question
  // to the person is open. A subagent's tool after its own question means it was answered: once no question is open,
  // the tab is busy again inside a turn and waiting outside one (a background subagent asked while the agent
  // waited). The agent's Stop, Interrupt or next prompt closes every question. A subagent's other events say nothing.
  const tabs = new Map<string, { inTurn?: boolean; asks: Set<string> }>();
  function afterQuestion(input: HookInput, answer: HookAnswer): HookAnswer {
    const key = String(input.terminal);
    let tab = tabs.get(key);
    if (!tab) tabs.set(key, tab = { asks: new Set() });
    const sub = subagentOf(input.payload);
    if (sub === null) {
      if (input.event === "UserPromptSubmit" || answer.status === "waiting") tab.asks.clear();
      if (answer.status) tab.inTurn = answer.status !== "waiting";
      return answer;
    }
    if (answer.status === "needsYou") {
      tab.asks.add(sub);
      return answer;
    }
    if (input.event === "PostToolUse" && tab.asks.delete(sub)) {
      if (tab.asks.size > 0) return {};
      return { status: tab.inTurn === false ? "waiting" : "busy" };
    }
    return answer;
  }

  // The reply's writes, one after another in the order of the hooks: a turn's clear never lands after its reply.
  // The status answers at once; a failed write only loses the reply.
  let writes: Promise<void> = Promise.resolve();
  function store(write: () => Promise<void>): void {
    writes = writes.then(write).catch((e) => ctxOf().log.warn("the latest reply was not kept", { error: String(e) }));
  }

  /** Keeps a terminal's latest reply under one key, and drops the keys of terminals that are gone. */
  async function keep(input: HookInput, reply: LatestReply): Promise<void> {
    const ctx = ctxOf();
    const p = input.payload as Record<string, unknown> | undefined;
    const sessionId = typeof p?.session_id === "string" ? p.session_id : input.sessionId ?? null;
    await ctx.storage.app.set("reply:" + input.terminal, ({ sessionId, reply } satisfies Kept) as unknown as Json);
    const live = await prune(ctx);
    for (const t of tabs.keys()) if (!live.has(t)) tabs.delete(t);
  }

  return {
    async detect(): Promise<Detected> {
      const f = await facts();
      if (!f) {
        return { installed: false, models: [], efforts: [], note: "Install Claude Code: claude is not on the PATH." };
      }
      const auth = await run(["auth", "status"]);
      const signedIn = signedInOf(auth.code, auth.out);
      const d: Detected = {
        installed: true,
        version: f.version,
        ...(signedIn === undefined ? {} : { signedIn }),
        models: [...MODELS],
        efforts: f.efforts,
        modes: [{ id: "code", label: "Code Mode" }],
      };
      if (f.missing.length) {
        // Unusable until updated: core shows the agent as failed with these words.
        const unusable = "Claude Code " + f.version + " has no " + f.missing.join(", ") +
          ": update it (claude update).";
        return { ...d, unusable };
      }
      if (signedIn === false) return { ...d, note: "Not signed in: run claude, then sign in." };
      return d;
    },

    async launch(input: LaunchInput): Promise<AdapterLaunch> {
      const f = await need();
      const sessionId = crypto.randomUUID();
      const argv = argvFor(input, sessionId, null);
      gate(f, argv);
      return { argv, sessionId, ...envOf(input) };
    },

    async resume(input: ResumeInput): Promise<AdapterLaunch> {
      const f = await need();
      const argv = argvFor(input, input.sessionId, input.sessionId);
      gate(f, argv);
      return { argv, ...envOf(input) };
    },

    onHook(input: HookInput): HookAnswer {
      const edge = turnEdge(input);
      if (edge) {
        // A new turn, or a Stop with no reply to keep (cut, or empty): the last turn's reply is not the latest any more.
        const reply = edge === "end" && !input.cut
          ? replyOf(input.event, input.payload, new Date().toISOString(), crypto.randomUUID())
          : null;
        const key = "reply:" + input.terminal;
        store(() => (reply ? keep(input, reply) : ctxOf().storage.app.delete(key)));
      }
      return afterQuestion(input, statusOf(input.event, input.payload));
    },

    // A plugin cannot read ~/.claude.json: agentloft asks the person.
    trusted: () => false,

    async latestReply(input: ReplyInput): Promise<LatestReply | null> {
      // The reply's writes so far land first: a read right after a Stop sees its reply.
      await writes;
      const e = await ctxOf().storage.app.get("reply:" + input.terminal);
      const kept = e?.value as unknown as Kept | undefined;
      if (!kept?.reply) return null;
      if (kept.sessionId !== null && kept.sessionId !== input.sessionId) return null;
      return kept.reply;
    },
  };
}

/** What the mode needs, and nothing else: the person's own subprocess scrub stands; the daemon knows a token-less aloft by
 * its terminal. */
function envOf(input: LaunchInput): { env?: Record<string, string> } {
  return input.mode === "code" ? { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } } : {};
}

/** The subagent a hook came from (its agent_id), or null for the agent's own. */
export function subagentOf(payload: unknown): string | null {
  const p = payload as Record<string, unknown> | null | undefined;
  return p && typeof p === "object" && typeof p.agent_id === "string" && p.agent_id !== "" ? p.agent_id : null;
}

/** The agent's own turn starting (a prompt) or ending (Stop), from a hook; a subagent's events are neither. A cut
 * hook has no payload: it is the agent's own (a subagent's end is SubagentStop). */
export function turnEdge(input: HookInput): "start" | "end" | null {
  if (subagentOf(input.payload) !== null) return null;
  return input.event === "UserPromptSubmit" ? "start" : input.event === "Stop" ? "end" : null;
}

/** Drops the kept replies of terminals no agent runs in any more; answers the terminals agents run in. */
export async function prune(ctx: Ctx): Promise<Set<string>> {
  const live = new Set((await ctx.agents.list()).map((a) => String(a.terminal)));
  let after: string | undefined;
  do {
    const page = await ctx.storage.app.list({ prefix: "reply:", ...(after === undefined ? {} : { after }) });
    for (const { key } of page.keys) {
      if (!live.has(key.slice("reply:".length))) await ctx.storage.app.delete(key);
    }
    after = page.next;
  } while (after !== undefined);
  return live;
}
