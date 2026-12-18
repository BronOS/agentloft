import { assertEquals, assertRejects } from "./assert.ts";
import { AgentloftError, HELD_MS, replyError, Rpc } from "../src/rpc.ts";
import type { Link } from "../src/link.ts";
import { AgentloftError as SdkError } from "../../sdk/src/plugin/errors.ts";

type Sent = {
  type: string;
  id: number;
  method: string;
  params: Record<string, unknown>;
  for?: number;
  timeoutMs?: number;
};

function fake() {
  const sent: Sent[] = [];
  const link = { send: (t: string) => sent.push(JSON.parse(t)), streams: {} } as unknown as Link;
  const rpc = new Rpc(link);
  const event = (call: number, kind: string, payload: unknown = {}, deadline = 10_000) =>
    rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: call,
      data: { call, kind, from: { principal: { kind: "owner" } }, deadline, payload },
    }));
  const answer = (id: number, result: unknown) => rpc.receive(JSON.stringify({ type: "response", id, result }));
  return { rpc, sent, event, answer };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await tick();
  if (!cond()) throw new Error("never happened");
}

Deno.test("a call is answered by its response or its error", async () => {
  const f = fake();
  const a = f.rpc.call("host.projects.list");
  const b = f.rpc.call("host.timers.every", { name: "t", seconds: 5 });
  f.answer(f.sent[0].id, { projects: [] });
  f.rpc.receive(
    JSON.stringify({
      type: "error",
      id: f.sent[1].id,
      error: { code: "badParams", message: "under 60 s", reason: "tooOften" },
    }),
  );
  assertEquals(await a, { projects: [] });
  const e = await assertRejects(() => b, AgentloftError);
  assertEquals([(e as AgentloftError).code, (e as AgentloftError).reason], ["badParams", "tooOften"]);
  assertEquals(f.sent[0].for, undefined, "the plugin's own work has no cause");
});

Deno.test("a call made for a handler carries its cause, through awaits and timers", async () => {
  const f = fake();
  f.rpc.handle("action", async () => {
    await f.rpc.call("host.notify", { text: "now" });
    await new Promise<void>((r) =>
      setTimeout(() => {
        f.rpc.call("host.notify", { text: "later" });
        r();
      }, 1)
    );
    return { done: true };
  });
  f.rpc.open();
  f.event(41, "action");
  await until(() => f.sent.length >= 1);
  f.answer(f.sent[0].id, {});
  await until(() => f.sent.some((s) => s.method === "host.reply"));
  const notes = f.sent.filter((s) => s.method === "host.notify");
  assertEquals(notes.map((s) => s.for), [41, 41]);
  const reply = f.sent.find((s) => s.method === "host.reply")!;
  assertEquals(reply.params, { call: 41, result: { done: true } });
  assertEquals(reply.for, undefined, "a reply is never sent for the call it answers");
});

Deno.test("work a handler leaves behind acts as the plugin itself once the call is answered", async () => {
  const f = fake();
  let later: () => void = () => {};
  const fired = new Promise<void>((r) => later = r);
  f.rpc.handle("view.message", () => {
    // A timer the handler starts and does not wait for: it runs after the reply.
    setTimeout(() => {
      f.rpc.call("host.views.post", { message: "late" });
      later();
    }, 5);
    return {};
  });
  f.rpc.open();
  f.event(42, "view.message");
  await fired;
  const sentOrder = f.sent.map((s) => s.method);
  assertEquals(sentOrder, ["host.reply", "host.views.post"]);
  assertEquals(f.sent[1].for, undefined, "the call it would name is no longer pending at the daemon");
});

Deno.test("calls wait until open", async () => {
  const f = fake();
  let ran = 0;
  f.rpc.handle("command", () => ++ran);
  f.event(1, "command");
  await tick();
  assertEquals(ran, 0);
  f.rpc.open();
  await until(() => ran === 1);
});

Deno.test("only answered kinds get a reply; a missing handler is unavailable", async () => {
  const f = fake();
  const seen: string[] = [];
  for (const kind of ["view.shown", "view.hidden", "view.disconnect", "view.message", "service"]) {
    f.rpc.handle(kind, () => void seen.push(kind));
  }
  f.rpc.open();
  f.event(1, "view.shown");
  f.event(2, "view.hidden");
  f.event(3, "view.disconnect");
  f.event(4, "view.message");
  f.event(5, "service");
  f.event(6, "timer");
  await until(() => f.sent.length === 3);
  await tick();
  const replies = f.sent.filter((s) => s.method === "host.reply").map((s) => s.params);
  assertEquals(seen.sort(), ["service", "view.disconnect", "view.hidden", "view.message", "view.shown"]);
  assertEquals(replies.map((r) => r.call).sort(), [4, 5, 6]);
  assertEquals((replies.find((r) => r.call === 6)!.error as { code: string }).code, "unavailable");
});

Deno.test("an unanswered kind's handler acts as the plugin itself: no call is pending to name", async () => {
  const f = fake();
  f.rpc.handle("view.shown", () => void f.rpc.call("host.views.post", {}));
  f.rpc.open();
  f.event(9, "view.shown");
  await until(() => f.sent.length === 1);
  assertEquals(f.sent[0].for, undefined);
});

Deno.test("a reply's error carries only the protocol's codes", () => {
  assertEquals(replyError(new AgentloftError("weird", "x")), { code: "failed", message: "x", reason: "weird" });
  assertEquals(replyError(new AgentloftError("limited", "slow", { retryMs: 50 })), {
    code: "limited",
    message: "slow",
    retryMs: 50,
  });
  assertEquals(replyError("text"), { code: "failed", message: "text" });
});

Deno.test("a thrown error becomes the reply's error", async () => {
  const f = fake();
  f.rpc.handle("command", () => {
    throw new AgentloftError("refused", "not for you", { reason: "guest" });
  });
  f.rpc.handle("action", () => {
    throw new Error("boom");
  });
  f.rpc.open();
  f.event(1, "command");
  f.event(2, "action");
  await until(() => f.sent.length === 2);
  const byCall = Object.fromEntries(f.sent.map((s) => [s.params.call, s.params.error]));
  assertEquals(byCall[1], { code: "refused", message: "not for you", reason: "guest" });
  assertEquals(byCall[2], { code: "failed", message: "boom" });
});

Deno.test("abort and the deadline reach the handler's signal", async () => {
  const f = fake();
  const reasons: string[] = [];
  f.rpc.handle("command", (_p, _f, signal) =>
    new Promise((_, reject) =>
      signal.addEventListener("abort", () => {
        reasons.push((signal.reason as AgentloftError).code);
        reject(signal.reason);
      })
    ));
  f.rpc.open();
  f.event(7, "command");
  f.event(8, "abort", { call: 7 });
  f.event(9, "command", {}, 5);
  await until(() => reasons.length === 2);
  assertEquals(reasons.sort(), ["cancelled", "timeout"]);
});

Deno.test("signals that come before their listener are held for it, in order, for a while", () => {
  let now = 1000;
  const sent: unknown[] = [];
  const link = { send: (t: string) => sent.push(t), streams: {} } as unknown as Link;
  const rpc = new Rpc(link, () => now);
  const signal = (call: number, sub: number, data: unknown) =>
    rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: call,
      data: { call, kind: "signal", from: { principal: { kind: "owner" } }, deadline: 0, payload: { sub, data } },
    }));
  signal(1, 7, "first");
  signal(2, 7, "second");
  signal(3, 8, "stale");
  const got: unknown[] = [];
  rpc.onSignal(7, (d) => got.push(d));
  signal(4, 7, "third");
  assertEquals(got, ["first", "second", "third"]);
  now += HELD_MS + 1;
  const late: unknown[] = [];
  rpc.onSignal(8, (d) => late.push(d));
  assertEquals(late, [], "held past HELD_MS: dropped");
  assertEquals(sent.length, 0);
});

Deno.test("signals reach their subscribers, even before open", () => {
  const f = fake();
  const got: unknown[] = [];
  const sub = f.rpc.onSignal(3, (d) => got.push(d));
  f.event(1, "signal", { sub: 3, data: { exit: 0 } });
  f.event(2, "signal", { sub: 4, data: "not mine" });
  assertEquals(got, [{ exit: 0 }]);
  sub.dispose();
  f.event(3, "signal", { sub: 3, data: "after" });
  assertEquals(got.length, 1);
  assertEquals(f.sent.length, 0, "signals are never answered");
});

Deno.test("an aborted call is cancelled at the daemon; a bad timeout is refused", async () => {
  const f = fake();
  const c = new AbortController();
  const p = f.rpc.call("host.processes.exec", {}, { signal: c.signal, timeoutMs: 30_000 });
  assertEquals(f.sent[0].timeoutMs, 30_000);
  c.abort();
  await assertRejects(() => p, AgentloftError, "aborted");
  assertEquals(f.sent[1].method, "host.cancel");
  assertEquals(f.sent[1].params, { request: f.sent[0].id });
  await assertRejects(() => f.rpc.call("x", {}, { timeoutMs: 60_001 }), AgentloftError, "timeoutMs");
});

Deno.test("the link's end rejects what is pending and every later call", async () => {
  const f = fake();
  const p = f.rpc.call("host.projects.list");
  f.rpc.end();
  assertEquals(((await assertRejects(() => p, AgentloftError)) as AgentloftError).code, "unavailable");
  await assertRejects(() => f.rpc.call("host.projects.list"), AgentloftError);
});

Deno.test("a reply keeps the SDK's AgentloftError: its code and reason", () => {
  const thrown = new SdkError("refused", "not this one", { reason: "planned" });
  assertEquals(replyError(thrown), { code: "refused", message: "not this one", reason: "planned" });
  // Any other Error is still `failed`, with its message only.
  assertEquals(replyError(new Error("boom")), { code: "failed", message: "boom" });
});

Deno.test("a method's own longest wait holds: oauth.authorize waits up to 5 min", async () => {
  const f = fake();
  f.rpc.call("host.oauth.authorize", {}, { timeoutMs: 300_000 });
  assertEquals(f.sent[0].timeoutMs, 300_000);
  await assertRejects(
    () => f.rpc.call("host.oauth.authorize", {}, { timeoutMs: 300_001 }),
    AgentloftError,
    "timeoutMs",
  );
  await assertRejects(() => f.rpc.call("host.notify", {}, { timeoutMs: 60_001 }), AgentloftError, "timeoutMs");
});

Deno.test("once a handler's signal is aborted, its further calls are cancelled here", async () => {
  const f = fake();
  let late: Promise<unknown> | undefined;
  let release!: () => void;
  f.rpc.handle("action", async (_p, _from, signal) => {
    await new Promise<void>((r) => release = r);
    assertEquals(signal.aborted, true);
    late = f.rpc.call("host.notify", { text: "after the abort" });
    late.catch(() => {});
  });
  f.rpc.open();
  f.event(7, "action");
  await until(() => release !== undefined);
  f.event(8, "abort", { call: 7 });
  release();
  await until(() => late !== undefined);
  const e = await assertRejects(() => late!, AgentloftError);
  assertEquals((e as AgentloftError).code, "cancelled");
  assertEquals(f.sent.filter((s) => s.method === "host.notify").length, 0, "nothing was sent");
});

Deno.test("a call held until open is dropped on its abort, and skipped once its deadline passed", async () => {
  const sent: Sent[] = [];
  const link = { send: (t: string) => sent.push(JSON.parse(t)), streams: {} } as unknown as Link;
  let now = 1_000;
  const rpc = new Rpc(link, () => now);
  const ran: number[] = [];
  rpc.handle("action", (p) => {
    ran.push((p as { n: number }).n);
    return {};
  });
  const event = (call: number, kind: string, payload: unknown, deadline: number) =>
    rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: call,
      data: { call, kind, from: { principal: { kind: "owner" } }, deadline, payload },
    }));
  event(1, "action", { n: 1 }, 10_000);
  event(2, "action", { n: 2 }, 2_000);
  event(3, "action", { n: 3 }, 10_000);
  event(4, "abort", { call: 3 }, 0);
  now += 5_000;
  rpc.open();
  await until(() => ran.length >= 1);
  await tick();
  assertEquals(ran, [1], "2 was past its deadline, 3 was aborted");
});

/** A handler that answers at once and leaves work behind (a timer): what that work's calls do, and what it sees. */
async function leftBehind(principal: Record<string, unknown>, guest?: string, via: "timer" | "signal" = "timer") {
  const f = fake();
  let call: Promise<unknown> | undefined;
  let seen: unknown = "unset";
  const later = () => {
    seen = f.rpc.current();
    call = f.rpc.call("host.notify", { text: "later" });
    call.catch(() => {});
  };
  f.rpc.handle("action", () => {
    // A timer, or a watch's listener that fires after the handler answered.
    if (via === "timer") setTimeout(later, 5);
    else f.rpc.onSignal(7, later);
    return {};
  });
  f.rpc.open();
  f.rpc.receive(JSON.stringify({
    type: "event",
    topic: "plugin.call",
    seq: 1,
    data: { call: 42, kind: "action", from: { principal, ...(guest ? { guest } : {}) }, deadline: 10_000, payload: {} },
  }));
  if (via === "signal") {
    // Once the handler has answered.
    await until(() => f.sent.some((s) => s.method === "host.reply"));
    f.rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: 2,
      data: { call: 43, kind: "signal", payload: { sub: 7, data: {} } },
    }));
  }
  await until(() => call !== undefined);
  return { f, call: call!, seen };
}

Deno.test("work left behind by a guest's call is refused here: the guest's call has ended (ADR 0024)", async () => {
  for (
    const [principal, guest, via] of [
      [{ kind: "guest", access: "write" }, undefined, "timer"],
      [{ kind: "plugin", plugin: "x" }, "read", "timer"],
      // A watch's listener registered by the guest's call, firing after it answered.
      [{ kind: "guest", access: "read" }, undefined, "signal"],
    ] as const
  ) {
    const { f, call, seen } = await leftBehind(principal, guest, via);
    const e = await assertRejects(() => call, AgentloftError);
    assertEquals([(e as AgentloftError).code, (e as AgentloftError).reason], ["cancelled", "callEnded"]);
    assertEquals((e as AgentloftError).message, "the guest's call has ended");
    assertEquals(f.sent.filter((s) => s.method === "host.notify").length, 0, "nothing was sent");
    assertEquals(seen, null);
  }
});

Deno.test("work left behind by an owner's call acts as the plugin, with no origin (ADR 0024)", async () => {
  for (const via of ["timer", "signal"] as const) {
    const { f, seen } = await leftBehind({ kind: "owner" }, undefined, via);
    const sent = f.sent.find((s) => s.method === "host.notify")!;
    assertEquals(sent.for, undefined, via);
    assertEquals(seen, null, "ctx.origin() is null there");
  }
});

Deno.test("a release still goes out after its call ended, as the plugin's own; under a live call it keeps its cause", async () => {
  const releases = [
    ["host.release", { hold: 1 }],
    ["host.unwatch", { sub: 2 }],
    ["host.processes.kill", { child: 3 }],
    ["host.views.close", { placement: 4 }],
    ["host.terminals.close", { terminal: 5 }],
  ] as const;
  // What a guest's ended call may still release: what the plugin itself holds, never a page or a terminal (ADR 0031).
  const guestEnded = ["host.release", "host.unwatch", "host.processes.kill"];
  const all = releases.map(([m]) => m as string);
  const cases = [
    { how: "owner's call aborted", guest: false, sent: all, for: undefined },
    { how: "guest's call aborted", guest: true, sent: guestEnded, for: undefined },
    { how: "guest's call answered", guest: true, sent: guestEnded, for: undefined },
    { how: "guest's call live", guest: true, sent: all, for: 42 },
  ] as const;
  for (const c of cases) {
    const f = fake();
    let release: (() => void) | undefined;
    const outcomes: Promise<unknown>[] = [];
    f.rpc.handle("action", (_p, _from, signal) => {
      release = () => {
        for (const [method, params] of releases) {
          outcomes.push(f.rpc.call(method, params).then(() => "ok", (e) => (e as AgentloftError).code));
        }
        outcomes.push(f.rpc.call("host.notify", { text: "x" }).then(() => "ok", (e) => (e as AgentloftError).code));
      };
      if (c.how.endsWith("aborted")) {
        // The handler's own clean-up once it is aborted (a `finally`), in its own context.
        return (async () => {
          await new Promise((r) => signal.addEventListener("abort", r));
          release!();
          throw signal.reason;
        })();
      }
      if (c.how.endsWith("live")) {
        release!();
        return new Promise(() => {});
      }
      setTimeout(() => release!(), 5);
      return {};
    });
    f.rpc.open();
    const from = c.guest ? { principal: { kind: "guest", access: "read" } } : { principal: { kind: "owner" } };
    f.rpc.receive(JSON.stringify({
      type: "event",
      topic: "plugin.call",
      seq: 1,
      data: { call: 42, kind: "action", from, deadline: 10_000, payload: {} },
    }));
    if (c.how.endsWith("aborted")) {
      await until(() => release !== undefined);
      f.rpc.receive(JSON.stringify({
        type: "event",
        topic: "plugin.call",
        seq: 2,
        data: { call: 43, kind: "abort", payload: { call: 42 } },
      }));
    }
    await until(() => outcomes.length === releases.length + 1);
    await tick();
    // The daemon's answers to what went out.
    for (const s of f.sent.filter((s) => s.type === "request")) f.answer(s.id as number, {});
    await Promise.all(outcomes);
    const sent = f.sent.filter((s) => all.includes(s.method));
    assertEquals(sent.map((s) => s.method), c.sent, c.how);
    assertEquals(sent.every((s) => s.for === c.for), true, `${c.how}: for ${c.for}`);
    if (!c.how.endsWith("live")) {
      const refused = await Promise.all(outcomes.slice(0, releases.length));
      assertEquals(
        refused.map((o, i) => [all[i], o !== "cancelled"]),
        all.map((m) => [m, c.sent.includes(m as never)]),
        `${c.how}: the rest refused`,
      );
      assertEquals(await outcomes[releases.length], "cancelled", "anything else is still refused");
    }
  }
});
