// The adapter's pure part: command lines, the home's files, the status map, the reply, and what --help says. The
// hook payloads follow Codex's hook input (session_id, hook_event_name, turn_id, last_assistant_message).

import {
  argvFor,
  CODEX_FLAGS,
  effortsOf,
  eventKey,
  gateKey,
  homeFiles,
  hooksJson,
  missingFlags,
  modelsOf,
  replyOf,
  statusOf,
  trustHash,
} from "../backend/codex.ts";
import type { LaunchInput } from "agentloft:plugin";

function eq(actual: unknown, expected: unknown, msg?: string): void {
  const a = Deno.inspect(actual, { depth: 10 });
  const e = Deno.inspect(expected, { depth: 10 });
  if (a !== e) throw new Error((msg ? msg + ": " : "") + "expected " + e + "\nactual   " + a);
}

const HOME = "/d/agents/agentloft.codex/homes/7";
const INPUT: LaunchInput = {
  project: "p1" as LaunchInput["project"],
  folder: "/work/app",
  terminal: 7 as LaunchInput["terminal"],
  isolated: false,
  hook: ["/opt/agentloft/aloft", "hook"],
  home: HOME,
};

const DANGEROUS = [
  "--dangerously-bypass-hook-trust",
  "--dangerously-bypass-approvals-and-sandbox",
  "danger-full-access",
  "--approve-for-me",
  "bypass_hook_trust",
  "shell_environment_policy",
  "untrusted",
  "never",
];

Deno.test("argv_never_dangerous", () => {
  for (const isolated of [false, true]) {
    for (const model of [undefined, "default", "gpt-6.2-sol", "--dangerously-bypass-hook-trust"]) {
      for (const effort of [undefined, "high", "x\ny", "--approve-for-me"]) {
        const input = { ...INPUT, isolated, model, effort };
        for (const argv of [argvFor(input, null), argvFor(input, "019a-uuid")]) {
          eq(argv.filter((a) => DANGEROUS.some((d) => a.includes(d))), [], JSON.stringify(input));
          eq(argv[0], "codex");
          eq(argv.includes("--no-daemon"), true, "tools and hooks run in the pty");
        }
      }
    }
  }
});

Deno.test("a new session's and a resume's command lines", () => {
  eq(argvFor({ ...INPUT, model: "gpt-6.2-sol", effort: "high" }, null), [
    "codex",
    "--no-daemon",
    "--model",
    "gpt-6.2-sol",
    "--config",
    "model_reasoning_effort=high",
  ]);
  eq(argvFor({ ...INPUT, model: "default", effort: "default" }, null), ["codex", "--no-daemon"]);
  eq(argvFor({ ...INPUT, model: "gpt-6.2-sol" }, "019a-uuid"), ["codex", "resume", "--no-daemon", "019a-uuid"]);
});

Deno.test("isolated: read-only, asks on request, and a resume keeps it", () => {
  const flags = ["--sandbox", "read-only", "--ask-for-approval", "on-request"];
  eq(argvFor({ ...INPUT, isolated: true }, null), ["codex", "--no-daemon", ...flags]);
  eq(argvFor({ ...INPUT, isolated: true }, "019a-uuid"), ["codex", "resume", "--no-daemon", ...flags, "019a-uuid"]);
});

Deno.test("hooks.json: every mapped event, 5 s, the event's name appended", () => {
  const doc = JSON.parse(hooksJson(["/opt/a b/aloft", "hook"])) as {
    hooks: Record<string, { hooks: { type: string; command: string; timeout: number }[] }[]>;
  };
  eq(Object.keys(doc.hooks).sort(), [
    "Interrupt",
    "PermissionRequest",
    "PostToolUse",
    "PreToolUse",
    "SessionStart",
    "Stop",
    "UserPromptSubmit",
  ]);
  for (const [event, groups] of Object.entries(doc.hooks)) {
    eq(groups[0].hooks, [{ type: "command", command: "'/opt/a b/aloft' hook " + event, timeout: 5 }], event);
  }
});

Deno.test("home_files_are_hooks_json_and_one_trust_table_a_hook_keyed_by_the_home", async () => {
  const files = await homeFiles(INPUT);
  eq(files.map((f) => f.name), ["hooks.json", "config.toml"]);
  const toml = files[1].text;
  const doc = JSON.parse(files[0].text);
  for (const event of Object.keys(doc.hooks)) {
    const key = eventKey(HOME, event);
    const table = '[hooks.state."' + key + '"]\ntrusted_hash = "' + (await trustHash(doc, event)) + '"';
    eq(toml.includes(table), true, event);
  }
  eq(eventKey(HOME, "PreToolUse"), HOME + "/hooks.json:pre_tool_use:0:0");
  eq(eventKey(HOME, "Stop"), HOME + "/hooks.json:stop:0:0");
  eq(/\bprojects\b|shell_environment_policy|AGENTLOFT_TOKEN/.test(toml), false, "no trust entry and no token");
  eq((await homeFiles({ ...INPUT, home: undefined })).length, 0, "no home, no files");
  const other = (await homeFiles({ ...INPUT, home: "/d/agents/agentloft.codex/homes/8" }))[1].text;
  eq(other.includes("/homes/7/"), false, "each terminal's home names only itself");
});

Deno.test("a home path with a quote is written as TOML reads it", async () => {
  const files = await homeFiles({ ...INPUT, home: '/d/we"ird\\home' });
  eq(files[1].text.includes('[hooks.state."/d/we\\"ird\\\\home/hooks.json:stop:0:0"]'), true, files[1].text);
});

Deno.test("the trust hash is the same for the same hook and differs between hooks", async () => {
  const a = JSON.parse(hooksJson(["/opt/aloft", "hook"]));
  const b = JSON.parse(hooksJson(["/opt/aloft", "hook"]));
  eq(await trustHash(a, "Stop"), await trustHash(b, "Stop"));
  eq((await trustHash(a, "Stop")) === (await trustHash(a, "SessionStart")), false);
});

const P = (event: string, extra: Record<string, unknown> = {}) => ({
  session_id: "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b",
  transcript_path: null,
  cwd: "/work/app",
  hook_event_name: event,
  model: "gpt-6.2-sol",
  turn_id: "t-1",
  ...extra,
});

Deno.test("the status map", () => {
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ["SessionStart", { source: "startup" }, "waiting"],
    ["UserPromptSubmit", { prompt: "hi" }, "busy"],
    ["PreToolUse", { tool_name: "shell" }, "busy"],
    ["PostToolUse", { tool_name: "shell" }, "busy"],
    ["PermissionRequest", { tool_name: "shell" }, "needsYou"],
    ["Stop", { last_assistant_message: "done" }, "waiting"],
    ["Interrupt", {}, "waiting"],
    ["SessionEnd", {}, undefined],
    ["PreCompact", {}, undefined],
  ];
  for (const [event, extra, status] of cases) eq(statusOf(event, P(event, extra)).status, status, event);
  eq(statusOf("Stop", P("Stop", { agent_id: "sub" })), {}, "a subagent's event");
  eq(statusOf("SessionStart", P("SessionStart")).sessionId, "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b");
  eq(statusOf("Stop", P("Stop")).sessionId, undefined);
});

Deno.test("the latest reply from Stop only", () => {
  const at = "2026-12-20T10:00:00.000Z";
  eq(replyOf("Stop", P("Stop", { last_assistant_message: "done" }), at, "t-1"), {
    markdown: "done",
    at,
    turnId: "t-1",
  });
  eq(replyOf("Stop", P("Stop"), at, "t-1"), null);
  eq(replyOf("Interrupt", P("Interrupt", { last_assistant_message: "x" }), at, "t-1"), null);
});

const HELP = [
  "Usage: codex [OPTIONS] [PROMPT]",
  "  -c, --config <key=value>   Override a configuration value",
  "  -m, --model <MODEL>        Model the agent should use",
  "  -s, --sandbox <SANDBOX_MODE>  [possible values: read-only, workspace-write, danger-full-access]",
  "  -a, --ask-for-approval <APPROVAL_POLICY>  [possible values: on-request, never]",
  "      --no-daemon            Run without the shared background server",
].join("\n");

Deno.test("version_gate_refuses_a_missing_flag", () => {
  eq(missingFlags(HELP, CODEX_FLAGS), []);
  eq(missingFlags(HELP.replace("--no-daemon", "--daemon-off"), CODEX_FLAGS), ["--no-daemon"]);
  eq(missingFlags(HELP.replace("on-request", "on-ask"), CODEX_FLAGS), ["--ask-for-approval on-request"]);
  eq(CODEX_FLAGS.some((f) => f.includes("dangerously")), false);
});

Deno.test("version_cache_key_is_path_and_version", async () => {
  const a = await gateKey("/opt/homebrew/bin/codex", "codex-cli 0.190.0");
  eq(a, await gateKey("/opt/homebrew/bin/codex", "codex-cli 0.190.0"));
  eq(a === await gateKey("/usr/local/bin/codex", "codex-cli 0.190.0"), false);
  eq(a === await gateKey("/opt/homebrew/bin/codex", "codex-cli 0.191.0"), false);
});

Deno.test("models and efforts from debug models", () => {
  const out = JSON.stringify({
    models: [
      {
        slug: "gpt-6.2-sol",
        display_name: "GPT-6.2 Sol",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
      },
      { slug: "hidden-one", visibility: "hide" },
      { slug: "gpt-6.2-astra" },
    ],
  });
  eq(modelsOf(out), [
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
    { id: "gpt-6.2-astra", label: "gpt-6.2-astra" },
  ]);
  eq(modelsOf("not json"), []);
  eq(effortsOf().map((e) => e.id), ["minimal", "low", "medium", "high", "xhigh"]);
});

// Waits for the real CLI: the payloads Codex sends are recorded by the by-hand check (scrubbed, then committed as
// fixtures/hook-payloads.json, a list of {event, payload, status}). Until then the tests above use payloads in the
// documented shape.
Deno.test({
  name: "recorded_hook_payloads_map_to_their_statuses (waits for the real Codex's recorded payloads)",
  ignore: true,
  async fn() {
    const url = new URL("./fixtures/hook-payloads.json", import.meta.url);
    const recorded: { event: string; payload: Record<string, unknown>; status?: string }[] = JSON.parse(
      await Deno.readTextFile(url),
    );
    for (const r of recorded) eq(statusOf(r.event, r.payload).status, r.status, r.event);
  },
});

// Waits for the real Codex: the hash Codex expects is what its hooks/list reports as currentHash for our hooks.json,
// which only the by-hand check records (fixtures/hooks-list.json: {hooksJson, entries: [{eventName, currentHash}]}).
// Until then trustHash is a guess, and Codex may leave our hooks untrusted.
Deno.test({
  name: "trust_hash_is_the_one_codex_reports (waits for a recording of the real Codex)",
  ignore: true,
  async fn() {
    const url = new URL("./fixtures/hooks-list.json", import.meta.url);
    const rec: { hooksJson: string; entries: { eventName: string; currentHash: string }[] } = JSON.parse(
      await Deno.readTextFile(url),
    );
    for (const e of rec.entries) {
      eq(await trustHash(JSON.parse(rec.hooksJson), e.eventName), e.currentHash, e.eventName);
    }
  },
});
