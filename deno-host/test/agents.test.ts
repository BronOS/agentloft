// The plugin side of agents on the real runtime core (rpc.ts) over a stand-in link: the adapter's calls as the daemon
// makes them, the hook answer's filter and deadline, ctx.agents, and where a send's outcome lands.

import { assertEquals } from "./assert.ts";
import { Rpc } from "../src/rpc.ts";
import type { Link } from "../src/link.ts";
import { HOOK_MS, install, type PluginDefinition } from "../src/lifecycle.ts";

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

Deno.test("on_hook_answers_carry_no_text", async () => {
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

Deno.test("a hook answer keeps only an adapter's status and a session id of the right shape", async () => {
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

Deno.test("an adapter that throws in onHook answers nothing, and core goes on", async () => {
  const w = adapterHost({
    onHook: () => {
      throw new Error("broken");
    },
  });
  const r = await w.reply(w.call("agent.hook", HOOK));
  assertEquals(r, { call: 1, result: {} });
});

Deno.test("an adapter slower than the hook's budget answers nothing at the budget", async () => {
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

Deno.test("a hook call with a shorter deadline is answered before it", async () => {
  const w = adapterHost({ onHook: () => new Promise(() => {}) });
  const t0 = Date.now();
  const r = await w.reply(w.call("agent.hook", HOOK, 300));
  assertEquals([r.result, Date.now() - t0 < 1_000], [{}, true]);
});

Deno.test("a missing adapter function is unavailable, a missing trusted is false", async () => {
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

Deno.test("trusted is true only for true, and false when it throws", async () => {
  for (const [fn, want] of [[() => true, true], [() => "yes", false], [() => Promise.reject(new Error("x")), false]]) {
    const w = adapterHost({ trusted: fn });
    assertEquals((await w.reply(w.call("agent.trusted", { folder: "/w" }))).result, want);
  }
});

Deno.test("the adapter gets the daemon's input as it came", async () => {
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

Deno.test("an adapter with no reply answers no reply", async () => {
  // The runtime core sends a handler's null as {}: the daemon reads both as no reply.
  for (const none of [() => undefined, () => null]) {
    const w = adapterHost({ latestReply: none });
    assertEquals((await w.reply(w.call("agent.reply", { sessionId: "s1", terminal: 7 }))).result, {});
  }
});
