// The adapter over a stand-in ctx: the CLI's answers are scripted per argv (each call counted, capped), the store is
// a map. What it checks: detect's calls, the version gate and its cache, launch and resume with the home's files, the
// kept reply, and the manifest.

import { codexAdapter, signedInOf } from "../backend/adapter.ts";
import type { AgentInfo, Ctx, HookInput, LaunchInput } from "agentloft:plugin";
import { AgentloftError } from "agentloft:plugin";
import manifest from "../plugin.json" with { type: "json" };

function eq(actual: unknown, expected: unknown, msg?: string): void {
  const a = Deno.inspect(actual, { depth: 10 });
  const e = Deno.inspect(expected, { depth: 10 });
  if (a !== e) throw new Error((msg ? msg + ": " : "") + "expected " + e + "\nactual   " + a);
}

const HELP = [
  "  -c, --config <key=value>   x",
  "  -m, --model <MODEL>        x",
  "  -s, --sandbox <MODE>  [possible values: read-only, workspace-write, danger-full-access]",
  "  -a, --ask-for-approval <POLICY>  [possible values: on-request, never]",
  "      --no-daemon            x",
].join("\n");
const RESUME_HELP = HELP.replace(/.*--config.*\n/, "").replace(/.*--model.*\n/, "");
const MODELS = JSON.stringify({ models: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" }] });

type Answer = { code: number; out: string };

function standIn(o: { path?: string | null; help?: string; login?: Answer; slowDelete?: boolean } = {}) {
  const calls: string[] = [];
  const store = new Map<string, unknown>();
  let live: number[] = [7];
  const answers: Record<string, Answer> = {
    "--version": { code: 0, out: "codex-cli 0.190.0\n" },
    "--help": { code: 0, out: o.help ?? HELP },
    "resume --help": { code: 0, out: RESUME_HELP },
    "login status": o.login ?? { code: 0, out: "Logged in using ChatGPT\n" },
    "debug models": { code: 0, out: MODELS },
  };
  const bytes = (s: string) => new TextEncoder().encode(s);
  const ctx = {
    processes: {
      which: (name: string) => {
        calls.push("which " + name);
        return Promise.resolve(o.path === undefined ? "/opt/homebrew/bin/codex" : o.path);
      },
      exec: (argv: readonly string[]) => {
        calls.push(argv.join(" "));
        if (calls.length > 50) throw new Error("too many calls");
        const a = answers[argv.slice(1).join(" ")];
        if (argv[0] !== "codex" || !a) throw new AgentloftError("refused", "not scripted: " + argv.join(" "));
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
  return { ctx, calls, store, answers, setLive: (t: number[]) => (live = t) };
}

const HOME = "/d/agents/agentloft.codex/homes/7";
const INPUT: LaunchInput = {
  project: "p1" as LaunchInput["project"],
  folder: "/work/app",
  terminal: 7 as LaunchInput["terminal"],
  isolated: false,
  hook: ["/opt/agentloft/aloft", "hook"],
  home: HOME,
  model: "gpt-6.2-sol",
  effort: "high",
};

async function refusal(p: unknown): Promise<AgentloftError | undefined> {
  try {
    await p;
  } catch (e) {
    return e as AgentloftError;
  }
  return undefined;
}

Deno.test("detect: its calls, signed in, models", async () => {
  const s = standIn();
  const d = await codexAdapter(() => s.ctx).detect();
  eq(s.calls, [
    "which codex",
    "codex --version",
    "codex --help",
    "codex resume --help",
    "codex login status",
    "codex debug models",
  ]);
  eq([d.installed, d.version, d.signedIn, d.models, d.efforts.length], [
    true,
    "codex-cli 0.190.0",
    true,
    [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }],
    5,
  ]);
  const out = standIn({ login: { code: 1, out: "Not logged in\n" } });
  const d2 = await codexAdapter(() => out.ctx).detect();
  eq([d2.signedIn, /sign/i.test(d2.note ?? "")], [false, true]);
  const none = standIn({ path: null });
  eq((await codexAdapter(() => none.ctx).detect()).installed, false);
});

Deno.test("version_gate_refuses_a_missing_flag", async () => {
  const s = standIn({ help: HELP.replace("--no-daemon", "--daemon") });
  const a = codexAdapter(() => s.ctx);
  const unusable = (await a.detect()).unusable;
  eq(unusable?.includes("--no-daemon"), true, "the agent is shown failed with these words");
  eq((await codexAdapter(() => standIn().ctx).detect()).unusable, undefined);
  const e = await refusal(a.launch(INPUT));
  eq([e?.code, e?.reason, e?.message.includes("--no-daemon")], ["failed", "versionGate", true]);
  // A resume is checked against resume's own help.
  const s2 = standIn();
  s2.answers["resume --help"] = { code: 0, out: RESUME_HELP.replace("on-request", "on-ask") };
  const a2 = codexAdapter(() => s2.ctx);
  eq((await a2.launch({ ...INPUT, isolated: true })).argv[0], "codex");
  const e2 = await refusal(a2.resume({ ...INPUT, isolated: true, sessionId: "019a-uuid" }));
  eq([e2?.reason, e2?.message.includes("--ask-for-approval on-request")], ["versionGate", true]);
});

Deno.test("version_cache_key_is_path_and_version", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
  await a.detect();
  await a.launch(INPUT);
  eq(s.calls.filter((c) => c === "codex --help").length, 1);
  s.answers["--version"] = { code: 0, out: "codex-cli 0.191.0\n" };
  await a.launch(INPUT);
  eq(s.calls.filter((c) => c === "codex --help").length, 2);
});

Deno.test("launch: the argv, no token through config, and the home's files keyed by the home", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
  const l = await a.launch(INPUT);
  eq(l.argv, ["codex", "--no-daemon", "--model", "gpt-6.2-sol", "--config", "model_reasoning_effort=high"]);
  eq([l.env, l.sessionId], [undefined, undefined], "Codex names its own session; no env carries the token");
  eq(l.homeFiles?.map((f) => f.name), ["hooks.json", "config.toml", "rules/agentloft.rules"]);
  eq(l.homeFiles?.[1].text.includes('[hooks.state."' + HOME + '/hooks.json:stop:0:0"]'), true);
  const r = await a.resume({ ...INPUT, sessionId: "019a-uuid" });
  eq(r.argv, ["codex", "resume", "--no-daemon", "019a-uuid"]);
  eq(r.homeFiles?.map((f) => f.name), l.homeFiles?.map((f) => f.name), "a resume's home is made again");
  eq([l.quietUntilPrompt, r.quietUntilPrompt], [true, true], "Codex runs no hook before its first prompt");
  eq(await a.trusted("/work/app"), false);
});

const hook = (event: string, payload: Record<string, unknown>): HookInput => ({
  event,
  payload: { session_id: "019a-uuid", hook_event_name: event, turn_id: "t-3", ...payload } as HookInput["payload"],
  terminal: 7 as HookInput["terminal"],
  project: "p1" as HookInput["project"],
  sessionId: "019a-uuid",
});

Deno.test("the reply is kept per terminal, for its session", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
  eq(await a.onHook(hook("Stop", { last_assistant_message: "done" })), { status: "waiting" });
  await new Promise((r) => setTimeout(r, 5));
  const r = await a.latestReply!({ sessionId: "019a-uuid", terminal: 7 as HookInput["terminal"] });
  eq([r?.markdown, r?.turnId], ["done", "t-3"]);
  eq(await a.latestReply!({ sessionId: "another", terminal: 7 as HookInput["terminal"] }), null);
});

const AT_7 = { sessionId: "019a-uuid", terminal: 7 as HookInput["terminal"] };
const cutHook = (event: string): HookInput => ({
  event,
  cut: true,
  terminal: 7 as HookInput["terminal"],
  project: "p1" as HookInput["project"],
  sessionId: "019a-uuid",
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("a new turn clears the last turn's reply", async () => {
  for (const start of [hook("UserPromptSubmit", { prompt: "next" }), cutHook("UserPromptSubmit")]) {
    const s = standIn();
    const a = codexAdapter(() => s.ctx);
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
    const a = codexAdapter(() => s.ctx);
    await a.onHook(hook("Stop", { last_assistant_message: "first" }));
    await wait(5);
    eq(await a.onHook(stop), { status: "waiting" });
    await wait(5);
    eq(await a.latestReply!(AT_7), null, Deno.inspect(stop.payload ?? "cut"));
  }
});

Deno.test("a subagent's events leave the reply", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
  await a.onHook(hook("Stop", { last_assistant_message: "first" }));
  await wait(5);
  await a.onHook(hook("UserPromptSubmit", { agent_id: "sub-1" }));
  await a.onHook(hook("Stop", { agent_id: "sub-1", last_assistant_message: "the subagent's" }));
  await wait(5);
  eq((await a.latestReply!(AT_7))?.markdown, "first");
});

Deno.test("a turn's start and its Stop in a row keep the Stop's reply", async () => {
  const s = standIn({ slowDelete: true });
  const a = codexAdapter(() => s.ctx);
  a.onHook(hook("UserPromptSubmit", { prompt: "next" }));
  a.onHook(hook("Stop", { last_assistant_message: "second" }));
  await wait(30);
  eq((await a.latestReply!(AT_7))?.markdown, "second");
});

Deno.test("a subagent's tool after its own question is busy, once", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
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
  const a = codexAdapter(() => s.ctx);
  const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
  eq(await a.onHook(hook("UserPromptSubmit", { prompt: "go" })), { status: "busy" });
  eq(await a.onHook(hook("Stop", { last_assistant_message: "started it" })), { status: "waiting" });
  eq(await a.onHook(sub("PermissionRequest", "bg-1")), { status: "needsYou" });
  eq(await a.onHook(sub("PostToolUse", "bg-1")), { status: "waiting" });
});

Deno.test("busy again only once no subagent's question is open", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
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
    const a = codexAdapter(() => s.ctx);
    const sub = (event: string, agent: string) => hook(event, { agent_id: agent, tool_name: "Bash" });
    await a.onHook(hook("UserPromptSubmit", { prompt: "go" }));
    eq(await a.onHook(sub("PermissionRequest", "sub-1")), { status: "needsYou" });
    await a.onHook(hook(end, {}));
    eq(await a.onHook(sub("PostToolUse", "sub-1")), {}, "the question closed with the agent's " + end);
  });
}

Deno.test("the latest reply is read after the writes before it", async () => {
  const s = standIn();
  const a = codexAdapter(() => s.ctx);
  a.onHook(hook("Stop", { last_assistant_message: "just now" }));
  eq((await a.latestReply!(AT_7))?.markdown, "just now");
});

Deno.test("the manifest: the home, and a dollar refused", () => {
  const m = manifest;
  eq(m.contributes.agent.home, {
    env: "CODEX_HOME",
    link: ["~/.codex/auth.json", "~/.codex/plugins"],
    copy: ["~/.codex/config.toml"],
    skills: "skills",
    allows: ["aloft room"],
  });
  eq(m.contributes.agent.refuses, ["$"], "a skill mention");
  eq([m.contributes.agent.isolated, m.contributes.agent.replies, m.capabilities.run], [true, true, ["codex"]]);
});

Deno.test("signed_in_is_unknown_unless_the_cli_says", () => {
  eq(signedInOf(2, "error: unrecognized subcommand 'login'\n"), undefined);
  eq(signedInOf(0, "some other text\n"), undefined);
  eq(signedInOf(1, "Not logged in\n"), false);
  eq(signedInOf(0, "Logged in using ChatGPT\n"), true);
});

Deno.test("a_gap_only_in_resume_help_leaves_new_sessions_usable", async () => {
  const s = standIn();
  s.answers["resume --help"] = { code: 0, out: RESUME_HELP.replace("on-request", "on-ask") };
  const a = codexAdapter(() => s.ctx);
  eq((await a.detect()).unusable, undefined, "a new session still starts");
  eq((await a.launch({ ...INPUT, isolated: true })).argv[0], "codex");
  const e = await refusal(a.resume({ ...INPUT, isolated: true, sessionId: "019a-uuid" }));
  eq(e?.reason, "versionGate", "the resume itself is refused, naming the flag");
});

Deno.test("resume_help_that_fails_is_read_from_the_main_help", async () => {
  const s = standIn();
  s.answers["resume --help"] = { code: 2, out: "error: unexpected argument '--help'\n" };
  const a = codexAdapter(() => s.ctx);
  eq((await a.detect()).unusable, undefined);
  eq((await a.resume({ ...INPUT, isolated: true, sessionId: "019a-uuid" })).argv.slice(0, 3), [
    "codex",
    "resume",
    "--no-daemon",
  ]);
});
