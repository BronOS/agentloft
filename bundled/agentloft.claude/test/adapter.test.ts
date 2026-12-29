// The adapter over a stand-in ctx: the CLI's answers are scripted per argv (each call counted, capped), the store is
// a map. What it checks: detect's calls, the version gate and its cache, launch and resume, the kept reply.

import { claudeAdapter, signedInOf } from "../backend/adapter.ts";
import type { AgentInfo, Ctx, HookInput, LaunchInput } from "agentloft:plugin";
import { AgentloftError } from "agentloft:plugin";

function eq(actual: unknown, expected: unknown, msg?: string): void {
  const a = Deno.inspect(actual, { depth: 10 });
  const e = Deno.inspect(expected, { depth: 10 });
  if (a !== e) throw new Error((msg ? msg + ": " : "") + "expected " + e + "\nactual   " + a);
}

const HELP = [
  "  --session-id <uuid>   x",
  "  --settings <json>     x",
  "  --plugin-dir <p>      x",
  "  --model <m>           x",
  "  --effort <level>      Effort level (low, medium, high)",
  "  -r, --resume [id]     x",
  "  --restricted          x",
  "  --strict-mcp-config   x",
  "  --tools <tools...>    x",
].join("\n");

type Answer = { code: number; out: string };

function standIn(
  o: { path?: string | null; version?: string; help?: string; auth?: Answer; slowDelete?: boolean } = {},
) {
  const calls: string[] = [];
  const store = new Map<string, unknown>();
  let live: number[] = [];
  const answers: Record<string, Answer> = {
    "--version": { code: 0, out: (o.version ?? "2.1.353 (Claude Code)") + "\n" },
    "--help": { code: 0, out: o.help ?? HELP },
    "auth status": o.auth ?? { code: 0, out: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) },
  };
  const bytes = (s: string) => new TextEncoder().encode(s);
  const ctx = {
    processes: {
      which: (name: string) => {
        calls.push("which " + name);
        return Promise.resolve(o.path === undefined ? "/usr/local/bin/claude" : o.path);
      },
      exec: (argv: readonly string[]) => {
        calls.push(argv.join(" "));
        if (calls.length > 50) throw new Error("too many calls");
        const a = answers[argv.slice(1).join(" ")];
        if (argv[0] !== "claude" || !a) throw new AgentloftError("refused", "not scripted: " + argv.join(" "));
        return Promise.resolve({
          code: a.code,
          signal: null,
          stdout: bytes(a.out),
          stderr: bytes(""),
          truncated: false,
        });
      },
    },
    storage: {
      app: {
        get: (key: string) => Promise.resolve(store.has(key) ? { value: store.get(key), revision: "1" } : null),
        set: (key: string, value: unknown) => (store.set(key, value), Promise.resolve({ revision: "1" })),
        // A slow delete lands after a set sent later, unless the adapter waits for it.
        delete: (key: string) =>
          o.slowDelete
            ? new Promise<void>((r) => setTimeout(() => (store.delete(key), r()), 3))
            : (store.delete(key), Promise.resolve()),
        list: (opts: { prefix?: string } = {}) =>
          Promise.resolve({
            keys: [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort().map((key) => ({
              key,
              revision: "1",
            })),
          }),
      },
    },
    agents: { list: () => Promise.resolve(live.map((terminal) => ({ terminal }) as unknown as AgentInfo)) },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  } as unknown as Ctx;
  return { ctx, calls, store, setLive: (t: number[]) => (live = t), answers };
}

const INPUT: LaunchInput = {
  project: "p1" as LaunchInput["project"],
  folder: "/work/app",
  terminal: 7 as LaunchInput["terminal"],
  isolated: false,
  hook: ["/opt/agentloft/aloft", "hook"],
  skills: "/d/skills/ab12/agentloft",
  model: "opus",
};

Deno.test("detect: its calls, signed in, models and efforts", async () => {
  const s = standIn();
  const d = await claudeAdapter(() => s.ctx).detect();
  eq(s.calls, ["which claude", "claude --version", "claude --help", "claude auth status"]);
  eq(d, {
    installed: true,
    version: "2.1.353 (Claude Code)",
    signedIn: true,
    models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }, { id: "haiku", label: "Haiku" }],
    efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
    modes: [{ id: "code", label: "Code Mode" }],
  });
});

Deno.test("detect: not installed, and not signed in", async () => {
  const none = standIn({ path: null });
  const d = await claudeAdapter(() => none.ctx).detect();
  eq([d.installed, none.calls], [false, ["which claude"]]);
  eq(typeof d.note, "string");
  for (const auth of [{ code: 1, out: JSON.stringify({ loggedIn: false }) }, { code: 1, out: "Not logged in" }]) {
    const s = standIn({ auth });
    const d2 = await claudeAdapter(() => s.ctx).detect();
    eq([d2.installed, d2.signedIn], [true, false], auth.out);
    eq(/sign/i.test(d2.note ?? ""), true, d2.note);
  }
  const odd = standIn({ auth: { code: 0, out: "something new" } });
  eq((await claudeAdapter(() => odd.ctx).detect()).signedIn, undefined, "unknown when it cannot tell");
});

Deno.test("version_gate_refuses_a_missing_flag", async () => {
  const s = standIn({ help: HELP.replace("--session-id", "--session") });
  const a = claudeAdapter(() => s.ctx);
  const d = await a.detect();
  // The agent is shown failed with these words; installed stays true.
  const unusable = d.unusable;
  eq([d.installed, unusable?.includes("--session-id"), unusable?.includes("2.1.353")], [true, true, true]);
  eq((await claudeAdapter(() => standIn().ctx).detect()).unusable, undefined);
  let err: AgentloftError | undefined;
  try {
    await a.launch(INPUT);
  } catch (e) {
    err = e as AgentloftError;
  }
  eq([err?.code, err?.reason, err?.message.includes("--session-id")], ["failed", "versionGate", true]);
  // A flag only isolation uses refuses only an isolated launch.
  const s2 = standIn({ help: HELP.replace("--strict-mcp-config", "") });
  const a2 = claudeAdapter(() => s2.ctx);
  eq((await a2.launch(INPUT)).argv[0], "claude");
  let err2: AgentloftError | undefined;
  try {
    await a2.resume({ ...INPUT, isolated: true, sessionId: "s-1" });
  } catch (e) {
    err2 = e as AgentloftError;
  }
  eq([err2?.reason, err2?.message.includes("--strict-mcp-config")], ["versionGate", true]);
});

Deno.test("version_cache_key_is_path_and_version", async () => {
  const s = standIn();
  const a = claudeAdapter(() => s.ctx);
  await a.detect();
  await a.launch(INPUT);
  eq(s.calls.filter((c) => c === "claude --help").length, 1, "--help is read once for a path and version");
  s.answers["--version"] = { code: 0, out: "2.1.354 (Claude Code)\n" };
  await a.launch(INPUT);
  eq(s.calls.filter((c) => c === "claude --help").length, 2, "an update is read again");
  eq([...s.store.keys()].filter((k) => k.startsWith("gate:")).length, 2);
  eq(
    [...s.store.values()].some((v) => JSON.stringify(v).includes("--session-id <uuid>")),
    false,
    "never the help text",
  );
});

Deno.test("a failed --help is not cached", async () => {
  const s = standIn();
  s.answers["--help"] = { code: 1, out: "" };
  const a = claudeAdapter(() => s.ctx);
  await a.detect();
  eq([...s.store.keys()].some((k) => k.startsWith("gate:")), false);
});

Deno.test("launch and resume", async () => {
  const s = standIn();
  const a = claudeAdapter(() => s.ctx);
  const l = await a.launch(INPUT);
  eq(typeof l.sessionId === "string" && /^[0-9a-f-]{36}$/.test(l.sessionId), true, String(l.sessionId));
  eq(l.argv.slice(0, 3), ["claude", "--session-id", l.sessionId]);
  eq(l.env, undefined, "the person's own subprocess scrub stands");
  eq(l.homeFiles, undefined);
  const r = await a.resume({ ...INPUT, sessionId: "s-9" });
  eq([r.argv.slice(0, 3), r.env, r.sessionId], [["claude", "--resume", "s-9"], undefined, undefined]);
  const env = { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" };
  eq((await a.launch({ ...INPUT, mode: "code" })).env, env);
  eq((await a.resume({ ...INPUT, mode: "code", sessionId: "s-9" })).env, env, "a resumed run is in it too");
  const none = standIn({ path: null });
  let code = "";
  try {
    await claudeAdapter(() => none.ctx).launch(INPUT);
  } catch (e) {
    code = (e as AgentloftError).code;
  }
  eq(code, "failed");
});

Deno.test("trusted answers false", async () => {
  const s = standIn();
  eq(await claudeAdapter(() => s.ctx).trusted("/work/app"), false);
  eq(s.calls, []);
});

const hook = (event: string, payload: Record<string, unknown>, terminal = 7): HookInput => ({
  event,
  payload: { session_id: "s-1", hook_event_name: event, ...payload } as HookInput["payload"],
  terminal: terminal as HookInput["terminal"],
  project: "p1" as HookInput["project"],
  sessionId: "s-1",
});

const settle = () => new Promise((r) => setTimeout(r, 5));

Deno.test("the reply is kept per terminal, for its session", async () => {
  const s = standIn();
  s.setLive([7, 8]);
  const a = claudeAdapter(() => s.ctx);
  eq(await a.onHook(hook("Stop", { last_assistant_message: "**done**" })), { status: "waiting" });
  await settle();
  const r = await a.latestReply!({ sessionId: "s-1", terminal: 7 as HookInput["terminal"] });
  eq([r?.markdown, typeof r?.at, typeof r?.turnId], ["**done**", "string", "string"]);
  eq(await a.latestReply!({ sessionId: "other", terminal: 7 as HookInput["terminal"] }), null, "another session");
  eq(await a.latestReply!({ sessionId: "s-1", terminal: 8 as HookInput["terminal"] }), null);
  await a.onHook(hook("Stop", { last_assistant_message: "second" }));
  await settle();
  eq((await a.latestReply!({ sessionId: "s-1", terminal: 7 as HookInput["terminal"] }))?.markdown, "second");
  eq([...s.store.keys()].filter((k) => k.startsWith("reply:")), ["reply:7"], "one key a terminal");
});

Deno.test("a reply of a terminal that is gone is removed", async () => {
  const s = standIn();
  const a = claudeAdapter(() => s.ctx);
  s.setLive([7, 8]);
  await a.onHook(hook("Stop", { last_assistant_message: "a" }, 7));
  await a.onHook(hook("Stop", { last_assistant_message: "b" }, 8));
  await settle();
  s.setLive([8, 9]);
  await a.onHook(hook("Stop", { last_assistant_message: "c" }, 9));
  await settle();
  eq([...s.store.keys()].filter((k) => k.startsWith("reply:")).sort(), ["reply:8", "reply:9"]);
});

const AT_7 = { sessionId: "s-1", terminal: 7 as HookInput["terminal"] };
const cutHook = (event: string): HookInput => ({
  event,
  cut: true,
  terminal: 7 as HookInput["terminal"],
  project: "p1" as HookInput["project"],
  sessionId: "s-1",
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("a new turn clears the last turn's reply", async () => {
  for (const start of [hook("UserPromptSubmit", { prompt: "next" }), cutHook("UserPromptSubmit")]) {
    const s = standIn();
    s.setLive([7]);
    const a = claudeAdapter(() => s.ctx);
    await a.onHook(hook("Stop", { last_assistant_message: "first" }));
    await wait(5);
    eq((await a.latestReply!(AT_7))?.markdown, "first");
    eq(await a.onHook(start), { status: "busy" });
    await wait(5);
    eq(await a.latestReply!(AT_7), null, start.cut ? "a cut prompt" : "a prompt");
  }
});

Deno.test("a Stop with no reply to keep clears the last one", async () => {
  for (const stop of [cutHook("Stop"), hook("Stop", { last_assistant_message: "" }), hook("Stop", {})]) {
    const s = standIn();
    s.setLive([7]);
    const a = claudeAdapter(() => s.ctx);
    await a.onHook(hook("Stop", { last_assistant_message: "first" }));
    await wait(5);
    eq(await a.onHook(stop), { status: "waiting" });
    await wait(5);
    eq(await a.latestReply!(AT_7), null, Deno.inspect(stop.payload ?? "cut"));
  }
});

Deno.test("a subagent's events leave the reply", async () => {
  const s = standIn();
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  await a.onHook(hook("Stop", { last_assistant_message: "first" }));
  await wait(5);
  await a.onHook(hook("UserPromptSubmit", { agent_id: "sub-1" }));
  await a.onHook(hook("Stop", { agent_id: "sub-1", last_assistant_message: "the subagent's" }));
  await wait(5);
  eq((await a.latestReply!(AT_7))?.markdown, "first");
});

Deno.test("a turn's start and its Stop in a row keep the Stop's reply", async () => {
  const s = standIn({ slowDelete: true });
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  a.onHook(hook("UserPromptSubmit", { prompt: "next" }));
  a.onHook(hook("Stop", { last_assistant_message: "second" }));
  await wait(30);
  eq((await a.latestReply!(AT_7))?.markdown, "second");
});

Deno.test("a subagent's tool after its own question is busy, once", async () => {
  const s = standIn();
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
  eq(await a.onHook(sub("PostToolUse", "sub-1")), {}, "no question before");
  eq(await a.onHook(sub("PermissionRequest", "sub-1")), { status: "needsYou" });
  eq(await a.onHook(sub("PostToolUse", "sub-2")), {}, "another subagent's tool");
  eq(await a.onHook(sub("PostToolUse", "sub-1")), { status: "busy" }, "its own tool after its question");
  eq(await a.onHook(sub("PostToolUse", "sub-1")), {}, "only once");
  eq(await a.onHook(sub("PermissionRequest", "sub-3")), { status: "needsYou" });
  eq(await a.onHook({ ...sub("PostToolUse", "sub-3"), terminal: 8 as HookInput["terminal"] }), {}, "another tab");
  eq(await a.onHook(sub("PostToolUse", "sub-3")), { status: "busy" });
});

Deno.test("a background subagent's answered question goes back to waiting while the agent waits", async () => {
  const s = standIn();
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
  eq(await a.onHook(hook("UserPromptSubmit", { prompt: "go" })), { status: "busy" });
  eq(await a.onHook(hook("Stop", { last_assistant_message: "started it" })), { status: "waiting" });
  eq(await a.onHook(sub("PermissionRequest", "bg-1")), { status: "needsYou" });
  eq(await a.onHook(sub("PostToolUse", "bg-1")), { status: "waiting" });
});

Deno.test("busy again only once no subagent's question is open", async () => {
  const s = standIn();
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
  await a.onHook(hook("UserPromptSubmit", { prompt: "go" }));
  eq(await a.onHook(sub("PermissionRequest", "sub-1")), { status: "needsYou" });
  eq(await a.onHook(sub("PermissionRequest", "sub-2")), { status: "needsYou" });
  eq(await a.onHook(sub("PostToolUse", "sub-1")), {}, "sub-2's question is still open");
  eq(await a.onHook(sub("PostToolUse", "sub-2")), { status: "busy" });
});

// One test per closing event, with nothing after it: each fails without its own close.
for (const end of ["Stop", "Interrupt", "UserPromptSubmit"]) {
  Deno.test(`the agent's ${end} closes its subagents' questions`, async () => {
    const s = standIn();
    s.setLive([7]);
    const a = claudeAdapter(() => s.ctx);
    const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
    await a.onHook(hook("UserPromptSubmit", { prompt: "go" }));
    eq(await a.onHook(sub("PermissionRequest", "sub-1")), { status: "needsYou" });
    await a.onHook(hook(end, {}));
    eq(await a.onHook(sub("PostToolUse", "sub-1")), {}, "the question closed with the agent's " + end);
  });
}

Deno.test("the latest reply is read after the writes before it", async () => {
  const s = standIn();
  s.setLive([7]);
  const a = claudeAdapter(() => s.ctx);
  a.onHook(hook("Stop", { last_assistant_message: "just now" }));
  eq((await a.latestReply!(AT_7))?.markdown, "just now");
});

Deno.test("a hook answers its status even when the store fails", async () => {
  const s = standIn();
  (s.ctx.storage.app as { set: unknown }).set = () => Promise.reject(new AgentloftError("limited", "full"));
  const a = claudeAdapter(() => s.ctx);
  eq(await a.onHook(hook("Stop", { last_assistant_message: "x" })), { status: "waiting" });
  eq(await a.onHook(hook("PreToolUse", { tool_name: "AskUserQuestion" })), { status: "needsYou" });
  await settle();
});

Deno.test("signed_in_is_unknown_unless_the_cli_says", () => {
  // An older CLI without the subcommand exits non-zero with a usage error: that says nothing about the sign-in.
  eq(signedInOf(1, "error: unknown command 'auth'\n"), undefined);
  eq(signedInOf(1, "Not logged in. Run claude to sign in.\n"), false);
  eq(signedInOf(0, JSON.stringify({ loggedIn: false })), false);
  eq(signedInOf(0, JSON.stringify({ loggedIn: true })), true);
});
