// The Codex adapter's calls: what is installed (detect), the command lines and the home's files (launch, resume),
// what a hook means (onHook), and the latest reply. The CLI is run only for detect and the version gate: which,
// --version, --help and resume --help (once a path and version, kept in the store), login status and debug models.

import { AgentloftError } from "agentloft:plugin";
import type {
  AdapterLaunch,
  AgentAdapter,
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
  CODEX_FLAGS,
  effortsOf,
  flagsOf,
  gateKey,
  homeFiles,
  missingFlags,
  modelsOf,
  replyOf,
  RESUME_FLAGS,
  statusOf,
} from "./codex.ts";

/** What --help and resume --help said, for one path and version. */
type Facts = { version: string; missing: string[]; resumeMissing: string[] };
type Kept = { sessionId: string | null; reply: LatestReply };

const MAX_OUTPUT = 1024 * 1024;
const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** Whether "codex login status" says signed in, by its words; undefined when they say neither (the exit code alone
 * may be a usage error from a CLI without the subcommand). */
export function signedInOf(_code: number | null, out: string): boolean | undefined {
  if (/\bnot (logged|signed) in\b/i.test(out)) return false;
  if (/\b(logged|signed) in\b/i.test(out)) return true;
  return undefined;
}

export function codexAdapter(ctxOf: () => Ctx): AgentAdapter {
  const run = async (args: string[]) => {
    const r = await ctxOf().processes.exec(["codex", ...args], { maxOutputBytes: MAX_OUTPUT });
    return { code: r.code, out: text(r.stdout) };
  };

  /** null: not installed. */
  async function facts(): Promise<Facts | null> {
    const ctx = ctxOf();
    const path = await ctx.processes.which("codex");
    if (!path) return null;
    const v = await run(["--version"]);
    const version = v.out.trim().split("\n")[0] ?? "";
    const key = await gateKey(path, version);
    const kept = await ctx.storage.app.get(key);
    if (kept) return { version, ...(kept.value as unknown as { missing: string[]; resumeMissing: string[] }) };
    const h = await run(["--help"]);
    const rh = await run(["resume", "--help"]);
    // A resume --help that fails says nothing about resume's flags: resume takes the main command's, as listed there.
    const resumeHelp = rh.code === 0 && rh.out.trim() ? rh.out : h.out;
    const read = { missing: missingFlags(h.out, CODEX_FLAGS), resumeMissing: missingFlags(resumeHelp, RESUME_FLAGS) };
    // Only a main help that was read whole is kept: a failed run is asked again next time.
    if (h.code === 0 && h.out.trim()) {
      await ctx.storage.app.set(key, read as unknown as Json);
    }
    return { version, ...read };
  }

  async function need(): Promise<Facts> {
    const f = await facts();
    if (!f) throw new AgentloftError("failed", "Codex is not installed: codex is not on the login PATH");
    return f;
  }

  /** The version gate: a flag (or a flag's value) this command line passes that --help does not list refuses it. */
  function gate(f: Facts, argv: string[], resume: boolean): void {
    const gaps = resume ? f.resumeMissing : f.missing;
    const missing = flagsOf(argv).filter((flag) => gaps.includes(flag));
    if (missing.length) {
      throw new AgentloftError(
        "failed",
        "Codex " + f.version + " has no " + missing.join(", ") + ": update it",
        { reason: "versionGate" },
      );
    }
  }

  async function keep(input: HookInput, reply: LatestReply): Promise<void> {
    const ctx = ctxOf();
    const p = input.payload as Record<string, unknown> | undefined;
    const sessionId = typeof p?.session_id === "string" ? p.session_id : input.sessionId ?? null;
    await ctx.storage.app.set("reply:" + input.terminal, ({ sessionId, reply } satisfies Kept) as unknown as Json);
    await prune(ctx);
  }

  async function launchOf(input: LaunchInput, resume: string | null): Promise<AdapterLaunch> {
    const f = await need();
    const argv = argvFor(input, resume);
    gate(f, argv, resume !== null);
    // No env: the token never goes through Codex's config; the daemon knows its aloft by its terminal.
    return { argv, homeFiles: await homeFiles(input) };
  }

  return {
    async detect(): Promise<Detected> {
      const f = await facts();
      if (!f) return { installed: false, models: [], efforts: [], note: "Install Codex: codex is not on the PATH." };
      const login = await run(["login", "status"]);
      const signedIn = signedInOf(login.code, login.out);
      const models = modelsOf((await run(["debug", "models"])).out);
      const d: Detected = {
        installed: true,
        version: f.version,
        ...(signedIn === undefined ? {} : { signedIn }),
        models,
        efforts: effortsOf(),
      };
      // Unusable until updated (core shows the agent as failed with these words). A gap only in resume's help
      // refuses just a resume, by name: new sessions still start.
      if (f.missing.length) {
        return { ...d, unusable: "Codex " + f.version + " has no " + f.missing.join(", ") + ": update it." };
      }
      if (signedIn === false) return { ...d, note: "Not signed in: run codex login." };
      return d;
    },

    launch: (input: LaunchInput) => launchOf(input, null),

    resume: (input: ResumeInput) => launchOf(input, input.sessionId),

    onHook(input: HookInput): HookAnswer {
      const reply = replyOf(input.event, input.payload, new Date().toISOString(), crypto.randomUUID());
      // The status answers at once; the reply is written after, and a failed write only loses the reply.
      if (reply) {
        keep(input, reply).catch((e) => ctxOf().log.warn("the latest reply was not kept", { error: String(e) }));
      }
      return statusOf(input.event, input.payload);
    },

    // A plugin cannot read ~/.codex: agentloft asks the person.
    trusted: () => false,

    async latestReply(input: ReplyInput): Promise<LatestReply | null> {
      const e = await ctxOf().storage.app.get("reply:" + input.terminal);
      const kept = e?.value as unknown as Kept | undefined;
      if (!kept?.reply) return null;
      if (kept.sessionId !== null && kept.sessionId !== input.sessionId) return null;
      return kept.reply;
    },
  };
}

/** Drops the kept replies of terminals no agent runs in any more. */
export async function prune(ctx: Ctx): Promise<void> {
  const live = new Set((await ctx.agents.list()).map((a) => String(a.terminal)));
  let after: string | undefined;
  do {
    const page = await ctx.storage.app.list({ prefix: "reply:", ...(after === undefined ? {} : { after }) });
    for (const { key } of page.keys) {
      if (!live.has(key.slice("reply:".length))) await ctx.storage.app.delete(key);
    }
    after = page.next;
  } while (after !== undefined);
}
