// The plugin side of agents on the real runtime core (rpc.ts) over a stand-in link: the adapter's calls as the daemon
// makes them, the hook answer's filter and deadline, ctx.agents, and where a send's outcome lands.

import { assertEquals } from "./assert.ts";
import { Rpc } from "../src/rpc.ts";
import type { Link } from "../src/link.ts";
import { HOOK_MS, install, type PluginDefinition } from "../src/lifecycle.ts";
import { encode, type Frame, FrameReader } from "../src/link.ts";
import { start } from "../src/main.ts";
import { createContext } from "../src/ctx/index.ts";
import type { HostInfo } from "../src/ctx/host.ts";
import type { SendOutcome } from "../../sdk/src/plugin/ctx.ts";
import type { TerminalId } from "../../sdk/src/plugin/from.ts";

/** Each test fails within 10 s, so a red one never hangs the run. */
function test(name: string, fn: () => Promise<void>): void {
  Deno.test(name, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(name + ": no result in 10 s")), 10_000);
    });
    try {
      await Promise.race([fn(), late]);
    } finally {
      clearTimeout(timer);
    }
  });
}

type Sent = { type: string; id: number; method: string; params: Record<string, unknown> };

/** The real runtime core over a link that records what the host sends; calls come in as the daemon sends them. */
function wire() {
  const sent: Sent[] = [];
  const link = { send: (t: string) => sent.push(JSON.parse(t)), streams: {} } as unknown as Link;
  const rpc = new Rpc(link);
  let seq = 0;
  const call = (kind: string, payload: unknown = {}, deadline = 10_000) => {
    const id = ++seq;
    rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: id,
      data: { call: id, kind, from: { principal: { kind: "owner" } }, deadline, payload },
    }));
    return id;
  };
  const answer = (id: number, result: unknown) => rpc.receive(JSON.stringify({ type: "response", id, result }));
  /** The host's reply to call \`id\`, once it comes (10 s at most, so a red test fails, never hangs). */
  const reply = async (id: number): Promise<{ result?: unknown; error?: { code: string; reason?: string } }> => {
    const end = Date.now() + 10_000;
    for (;;) {
      const r = sent.find((s) => s.method === "host.reply" && s.params.call === id);
      if (r) return r.params as { result?: unknown; error?: { code: string } };
      if (Date.now() > end) throw new Error("no reply to call " + id);
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  return { rpc, sent, call, answer, reply };
}

function adapterHost(agent: unknown) {
  const w = wire();
  const def = { activate() {}, agent } as unknown as PluginDefinition;
  install(w.rpc, def, () => {});
  w.rpc.open();
  return w;
}

const HOOK = { event: "Stop", payload: {}, terminal: 7, project: "p1" };

test("on_hook_answers_carry_no_text", async () => {
  const w = adapterHost({
    onHook: () => ({
      status: "waiting",
      sessionId: "abc-1",
      title: "t".repeat(300),
      reply: "typed into the agent",
      stdout: "{}",
      text: "x",
    }),
  });
  const r = await w.reply(w.call("agent.hook", HOOK));
  assertEquals(r.result, { status: "waiting", sessionId: "abc-1", title: "t".repeat(200) });
});

test("a hook answer keeps only an adapter's status and a session id of the right shape", async () => {
  for (
    const [answer, kept] of [
      [{ status: "starting" }, {}],
      [{ status: "exited" }, {}],
      [{ status: "needsYou" }, { status: "needsYou" }],
      [{ sessionId: "-rm" }, {}],
      [{ sessionId: "a".repeat(129) }, {}],
      [{ sessionId: "s.1_2-3" }, { sessionId: "s.1_2-3" }],
      [{ title: 5 }, {}],
      ["busy", {}],
      [null, {}],
    ] as const
  ) {
    const w = adapterHost({ onHook: () => answer });
    assertEquals((await w.reply(w.call("agent.hook", HOOK))).result, kept, JSON.stringify(answer));
  }
});

test("an adapter that throws in onHook answers nothing, and core goes on", async () => {
  const w = adapterHost({
    onHook: () => {
      throw new Error("broken");
    },
  });
  const r = await w.reply(w.call("agent.hook", HOOK));
  assertEquals(r, { call: 1, result: {} });
});

test("an adapter slower than the hook's budget answers nothing at the budget", async () => {
  const w = adapterHost({ onHook: () => new Promise((r) => setTimeout(() => r({ status: "busy" }), 3_000)) });
  const t0 = Date.now();
  const id = w.call("agent.hook", HOOK, 2_000);
  const r = await w.reply(id);
  const took = Date.now() - t0;
  assertEquals(r.result, {});
  assertEquals(took >= HOOK_MS - 50 && took < HOOK_MS + 400, true, "answered after " + took + " ms");
  // The late answer is dropped: no second reply.
  await new Promise((r) => setTimeout(r, 1_700));
  assertEquals(w.sent.filter((s) => s.method === "host.reply").length, 1);
});

test("a hook call with a shorter deadline is answered before it", async () => {
  const w = adapterHost({ onHook: () => new Promise(() => {}) });
  const t0 = Date.now();
  const r = await w.reply(w.call("agent.hook", HOOK, 300));
  assertEquals([r.result, Date.now() - t0 < 1_000], [{}, true]);
});

test("a missing adapter function is unavailable, a missing trusted is false", async () => {
  const w = adapterHost({ detect: () => ({ installed: true, models: [], efforts: [] }) });
  for (const kind of ["agent.launch", "agent.resume", "agent.reply"]) {
    const r = await w.reply(w.call(kind, {}));
    assertEquals(r.error?.code, "unavailable", kind);
  }
  assertEquals((await w.reply(w.call("agent.trusted", { folder: "/w" }))).result, false);
  const none = adapterHost(undefined);
  assertEquals((await none.reply(none.call("agent.detect"))).error?.code, "unavailable");
  assertEquals((await none.reply(none.call("agent.hook", HOOK))).error?.code, "unavailable");
});

test("trusted is true only for true, and false when it throws", async () => {
  for (const [fn, want] of [[() => true, true], [() => "yes", false], [() => Promise.reject(new Error("x")), false]]) {
    const w = adapterHost({ trusted: fn });
    assertEquals((await w.reply(w.call("agent.trusted", { folder: "/w" }))).result, want);
  }
});

test("the adapter gets the daemon's input as it came", async () => {
  const seen: unknown[] = [];
  const w = adapterHost({
    detect: () => ({ installed: true, version: "1.2", models: [{ id: "default", label: "Default" }], efforts: [] }),
    launch: (i: unknown) => (seen.push(i), { argv: ["claude"], sessionId: "s1" }),
    resume: (i: unknown) => (seen.push(i), { argv: ["claude", "--resume", "s1"] }),
    latestReply: (i: unknown) => (seen.push(i), { markdown: "hi", at: "2026-12-20T00:00:00Z", turnId: "t1" }),
  });
  const input = { project: "p1", folder: "/w", terminal: 7, isolated: false, hook: ["aloft", "hook"] };
  assertEquals((await w.reply(w.call("agent.launch", input))).result, { argv: ["claude"], sessionId: "s1" });
  const resumed = (await w.reply(w.call("agent.resume", { ...input, sessionId: "s1" }))).result;
  assertEquals(resumed, { argv: ["claude", "--resume", "s1"] });
  const reply = (await w.reply(w.call("agent.reply", { sessionId: "s1", terminal: 7 }))).result;
  assertEquals(reply, { markdown: "hi", at: "2026-12-20T00:00:00Z", turnId: "t1" });
  assertEquals(seen, [input, { ...input, sessionId: "s1" }, { sessionId: "s1", terminal: 7 }]);
  const d = (await w.reply(w.call("agent.detect"))).result;
  assertEquals(d, { installed: true, version: "1.2", models: [{ id: "default", label: "Default" }], efforts: [] });
});

test("an adapter with no reply answers no reply", async () => {
  // The runtime core sends a handler's null as {}: the daemon reads both as no reply.
  for (const none of [() => undefined, () => null]) {
    const w = adapterHost({ latestReply: none });
    assertEquals((await w.reply(w.call("agent.reply", { sessionId: "s1", terminal: 7 }))).result, {});
  }
});

// ctx.agents and the outcome of a send ---------------------------------------------------------------------------

const INFO = { plugin: { id: "dev.example.notes", version: "1.0.0", dataDir: "/d" } } as unknown as HostInfo;

function ctxHost() {
  const w = wire();
  const { ctx, release } = createContext(w.rpc, INFO);
  w.rpc.open();
  const answered = new Set<number>();
  /** Answers the host's next unanswered call to \`method\` (10 s at most). */
  const respond = async (method: string, result: unknown) => {
    const end = Date.now() + 10_000;
    for (;;) {
      const s = w.sent.find((s) => s.type === "request" && s.method === method && !answered.has(s.id));
      if (s) {
        answered.add(s.id);
        w.answer(s.id, result);
        return s.params;
      }
      if (Date.now() > end) throw new Error("no call to " + method);
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  const signal = (sub: number, data: unknown) => w.call("signal", { sub, data });
  return { ...w, ctx, release, respond, signal };
}

const agent = (terminal: number, status: string) => ({
  terminal,
  project: "p1",
  agent: "claude",
  label: "Claude Code",
  mark: "C",
  status,
  queued: 0,
  isolated: false,
});

test("a_status_the_reader_does_not_know_reads_as_unknown", async () => {
  const h = ctxHost();
  const listed = h.ctx.agents.list();
  await h.respond("host.agents.list", { agents: [agent(1, "sleeping"), agent(2, "busy"), agent(3, "needsYou")] });
  assertEquals((await listed).map((a) => a.status), ["unknown", "busy", "needsYou"]);

  const seen: string[][] = [];
  const watching = h.ctx.agents.watch((list) => seen.push(list.map((a) => a.status)));
  await h.respond("host.agents.watch", { sub: 5 });
  await watching;
  h.signal(5, { snapshot: [agent(1, "dozing"), agent(2, "waiting")] });
  h.signal(5, { snapshot: [agent(1, "exited")] });
  h.signal(5, { snapshot: { agents: [agent(2, "napping")] } });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(seen, [["unknown", "waiting"], ["exited"], ["unknown"]]);
});

test("ctx.agents calls the daemon with the plugin's words", async () => {
  const h = ctxHost();
  const kinds = h.ctx.agents.kinds();
  assertEquals(await h.respond("host.agents.kinds", { agents: [] }), {});
  assertEquals(await kinds, []);

  const opened = h.ctx.agents.open({ agent: "claude", model: "default", project: "p1" as never });
  const params = await h.respond("host.agents.open", { terminal: 9, sub: 4 });
  assertEquals(params, { project: "p1", agent: "claude", model: "default" });
  const handle = await opened;
  assertEquals(handle.terminal, 9);
  h.signal(4, { ended: { code: 0 } });
  assertEquals(await handle.ended, { code: 0 });

  const reply = h.ctx.agents.latestReply(9 as TerminalId);
  assertEquals(await h.respond("host.agents.latestReply", { reply: null }), { terminal: 9 });
  assertEquals(await reply, null);
  const reply2 = h.ctx.agents.latestReply(9 as TerminalId);
  await h.respond("host.agents.latestReply", { reply: { markdown: "m", at: "t", turnId: "1" } });
  assertEquals(await reply2, { markdown: "m", at: "t", turnId: "1" });

  const sending = h.ctx.agents.send(9 as TerminalId, "hello");
  assertEquals(await h.respond("host.agents.send", { send: "s1" }), { terminal: 9, text: "hello" });
  const sent = await sending;
  assertEquals(sent.id, "s1");
  const cancelling = sent.cancel();
  assertEquals(await h.respond("host.agents.cancel", {}), { send: "s1" });
  await cancelling;
});

test("a live handle settles with its outcome, and the handler is not called for it", async () => {
  const h = ctxHost();
  const told: SendOutcome[] = [];
  h.ctx.agents.onSendOutcome((o) => told.push(o));
  const sending = h.ctx.agents.send(9 as TerminalId, "hello");
  await h.respond("host.agents.send", { send: "s1" });
  const sent = await sending;
  const id = h.call("sendOutcome", { id: "s1", terminal: 9, outcome: "dropped", reason: "closed" });
  assertEquals(await sent.outcome, { id: "s1", terminal: 9, outcome: "dropped", reason: "closed" });
  assertEquals((await h.reply(id)).result, {});
  assertEquals(told, []);
});

test("an outcome that comes before the send's answer still settles its handle", async () => {
  const h = ctxHost();
  const told: SendOutcome[] = [];
  h.ctx.agents.onSendOutcome((o) => told.push(o));
  const sending = h.ctx.agents.send(9 as TerminalId, "/clear");
  await new Promise((r) => setTimeout(r, 5));
  const id = h.call("sendOutcome", { id: "s2", terminal: 9, outcome: "refused", reason: "prefix" });
  await new Promise((r) => setTimeout(r, 5));
  await h.respond("host.agents.send", { send: "s2" });
  const sent = await sending;
  assertEquals(await sent.outcome, { id: "s2", terminal: 9, outcome: "refused", reason: "prefix" });
  assertEquals((await h.reply(id)).result, {});
  assertEquals(told, []);
});

test("outcome_without_a_handle_reaches_on_send_outcome", async () => {
  const h = ctxHost();
  const told: SendOutcome[] = [];
  h.ctx.agents.onSendOutcome((o) => told.push(o));
  const id = h.call("sendOutcome", { id: "old", terminal: 3, outcome: "delivered" });
  assertEquals((await h.reply(id)).result, {});
  assertEquals(told, [{ id: "old", terminal: 3, outcome: "delivered" }]);
});

test("outcome_with_a_view_reaches_that_view", async () => {
  const h = ctxHost();
  const byView: SendOutcome[] = [];
  const byAgents: SendOutcome[] = [];
  h.ctx.views.onSendOutcome("panel", (o) => byView.push(o));
  h.ctx.agents.onSendOutcome((o) => byAgents.push(o));
  const one = { id: "v1", terminal: 3, outcome: "delivered", placement: 12, view: "panel" };
  await h.reply(h.call("sendOutcome", one));
  assertEquals([byView, byAgents], [[one], []]);
  // A view with no handler of its own: the plugin's handler hears it.
  const two = { id: "v2", terminal: 3, outcome: "dropped", reason: "cleared", placement: 13, view: "other" };
  await h.reply(h.call("sendOutcome", two));
  assertEquals([byView, byAgents], [[one], [two]]);
});

test("an outcome nobody waits for is answered, and a second handler is refused", async () => {
  const h = ctxHost();
  assertEquals((await h.reply(h.call("sendOutcome", { id: "x", terminal: 1, outcome: "delivered" }))).result, {});
  const reg = h.ctx.agents.onSendOutcome(() => {});
  let refused = false;
  try {
    h.ctx.agents.onSendOutcome(() => {});
  } catch {
    refused = true;
  }
  assertEquals(refused, true);
  reg.dispose();
  h.ctx.agents.onSendOutcome(() => {}).dispose();
});

test("a send refuses what is not text before it reaches the daemon", async () => {
  const h = ctxHost();
  let code = "";
  try {
    await h.ctx.agents.send(9 as TerminalId, 5 as unknown as string);
  } catch (e) {
    code = (e as { code: string }).code;
  }
  assertEquals([code, h.sent.some((s) => s.method === "host.agents.send")], ["badParams", false]);
});

test("on_send_text_gets_the_send_id", async () => {
  const h = ctxHost();
  const seen: string[] = [];
  h.ctx.views.onSendText("panel", (r) => (seen.push(r.id), "the text"));
  await h.reply(h.call("view.connect", { instance: 11, placement: 12, view: "panel", host: "tab" }));
  const r = await h.reply(h.call("sendText", { id: "send-41", placement: 12 }));
  assertEquals([r.result, seen], [{ text: "the text" }, ["send-41"]]);
});

test("on_send_text_may_give_a_typed_line", async () => {
  const h = ctxHost();
  const line = "These are my notes on your reply above; please address each one.";
  h.ctx.views.onSendText("panel", () => ({ text: "the notes", typed: line }));
  h.ctx.views.onSendText("plain", () => ({ text: "just text" }));
  await h.reply(h.call("view.connect", { instance: 11, placement: 12, view: "panel", host: "tab" }));
  await h.reply(h.call("view.connect", { instance: 13, placement: 14, view: "plain", host: "tab" }));
  const r = await h.reply(h.call("sendText", { id: "send-1", placement: 12 }));
  assertEquals(r.result, { text: "the notes", typed: line });
  const plain = await h.reply(h.call("sendText", { id: "send-2", placement: 14 }));
  assertEquals(plain.result, { text: "just text" });
});

test("on_send_text_answers_text_or_text_and_a_line", async () => {
  const h = ctxHost();
  const answers: unknown[] = [{ typed: "x" }, { text: "t", typed: 3 }, 7, null];
  let i = 0;
  h.ctx.views.onSendText("panel", () => answers[i++] as string);
  await h.reply(h.call("view.connect", { instance: 11, placement: 12, view: "panel", host: "tab" }));
  for (const _ of answers) {
    const r = await h.reply(h.call("sendText", { id: "send-1", placement: 12 }));
    assertEquals((r.error as { code: string }).code, "badParams", JSON.stringify(r));
  }
});

test("on_item_text_gets_the_item_s_key", async () => {
  const h = ctxHost();
  const seen: string[] = [];
  const item = h.ctx.views.onItemText("mail", (r) => (seen.push(r.key), "the \ud83d mail"));
  // The placement need not be known here: a backend that started again hears of it first by this.
  const ask = () => h.reply(h.call("itemText", { placement: 12, view: "mail", key: "thread-7" }));
  assertEquals([(await ask()).result, seen], [{ text: "the \ufffd mail" }, ["thread-7"]]);
  item.dispose();
  assertEquals(((await ask()).error as { reason: string }).reason, "noHandler");
});

test("on_item_text_answers_a_string_of_a_length_the_daemon_reads", async () => {
  const h = ctxHost();
  const answers: unknown[] = ["\u{1f4e7}".repeat(100_000), { text: "x" }, null, 7];
  let i = 0;
  h.ctx.views.onItemText("mail", () => answers[i++] as string);
  const ask = () => h.reply(h.call("itemText", { placement: 12, view: "mail", key: "k" }));
  const { text } = (await ask()).result as { text: string };
  assertEquals([text.length, text.isWellFormed()], [64 * 1024, true]);
  for (const _ of answers.slice(1)) {
    assertEquals(((await ask()).error as { code: string }).code, "badParams");
  }
});

test("a_backend_s_send_types_no_line", async () => {
  const h = ctxHost();
  let code = "";
  try {
    const options = { typed: "please" } as unknown as Parameters<typeof h.ctx.agents.send>[2];
    await h.ctx.agents.send(9 as TerminalId, "hello", options);
  } catch (e) {
    code = (e as { code: string }).code;
  }
  assertEquals([code, h.sent.some((s) => s.method === "host.agents.send")], ["badParams", false]);
});

test("a_send_s_options_are_an_object", async () => {
  const h = ctxHost();
  const codes: string[] = [];
  for (const options of ["typed", 7, true, ["typed"]]) {
    try {
      await h.ctx.agents.send(9 as TerminalId, "hello", options as unknown as Parameters<typeof h.ctx.agents.send>[2]);
      codes.push("sent");
    } catch (e) {
      codes.push((e as { code?: string }).code ?? String(e));
    }
  }
  assertEquals([codes, h.sent.some((s) => s.method === "host.agents.send")], [Array(4).fill("badParams"), false]);
});

// the real host ----------------------------------------------------------------------------------------------------

test("an adapter plugin answers through the real host", async () => {
  const heard = ((globalThis as Record<string, unknown>).agentFixture = []) as unknown[];
  const toHost = new TransformStream<Uint8Array, Uint8Array>();
  const fromHost = new TransformStream<Uint8Array, Uint8Array>();
  const daemon = toHost.writable.getWriter();
  const frames = new FrameReader(fromHost.readable);
  const exits: number[] = [];
  const done = start({
    readable: toHost.readable,
    writable: fromHost.writable,
    main: new URL("./fixtures/agent.ts", import.meta.url).href,
    createContext,
    exit: (code) => void exits.push(code),
  });
  const send = (msg: unknown) => daemon.write(encode({ kind: "json", text: JSON.stringify(msg) }));
  const next = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const f: Frame | null = await frames.next();
      if (!f) throw new Error("the host's output ended");
      if (f.kind === "json") return JSON.parse(f.text);
    }
  };
  const ask = async (call: number, kind: string, payload: unknown = {}) => {
    await send({
      type: "event",
      topic: "plugin.call",
      seq: call,
      data: { call, kind, from: { principal: { kind: "owner" } }, deadline: 5_000, payload },
    });
    for (;;) {
      const m = await next();
      const p = m.params as { call?: number } | undefined;
      if (m.method === "host.reply" && p?.call === call) return m.params;
    }
  };
  const ready = await next();
  await send({
    type: "response",
    id: ready.id,
    result: { plugin: { id: "dev.example.agent", version: "1.0.0", dataDir: "/d" } },
  });
  assertEquals(await ask(1, "agent.detect"), {
    call: 1,
    result: {
      installed: true,
      version: "1.0",
      signedIn: true,
      models: [{ id: "default", label: "Default" }],
      efforts: [],
    },
  });
  assertEquals(await ask(2, "agent.hook", HOOK), { call: 2, result: { status: "busy", title: "x".repeat(200) } });
  assertEquals(await ask(3, "agent.trusted", { folder: "/w" }), { call: 3, result: true });
  assertEquals(await ask(4, "agent.reply", { sessionId: "s1", terminal: 7 }), {
    call: 4,
    error: { code: "unavailable", message: "this plugin's agent adapter has no latestReply", reason: "noHandler" },
  });
  assertEquals(await ask(5, "sendOutcome", { id: "old", terminal: 3, outcome: "delivered" }), { call: 5, result: {} });
  assertEquals(heard, [{ id: "old", terminal: 3, outcome: "delivered" }]);
  await daemon.close();
  await done;
  assertEquals(exits, [0]);
});
