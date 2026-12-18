import { assertEquals } from "./assert.ts";
import { encode, type Frame, FrameReader } from "../src/link.ts";
import { start } from "../src/main.ts";

type Fixture = { events: string[]; release?: () => void; fail?: boolean };
const g = globalThis as Record<string, unknown>;

function pipe() {
  return new TransformStream<Uint8Array, Uint8Array>();
}

const tick = () => new Promise((r) => setTimeout(r, 1));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !cond(); i++) await tick();
  if (!cond()) throw new Error("never happened");
}

/** A host started on the fixture plugin, with the daemon's ends of its pipes. */
function host(fixture: Fixture) {
  g.fixture = fixture;
  const toHost = pipe();
  const fromHost = pipe();
  const daemon = toHost.writable.getWriter();
  const frames = new FrameReader(fromHost.readable);
  const exits: number[] = [];
  const done = start({
    readable: toHost.readable,
    writable: fromHost.writable,
    main: new URL("./fixtures/plugin.ts", import.meta.url).href + "?" + Math.random(),
    createContext: (rpc, info) => ({ ctx: { rpc, info }, release: () => void fixture.events.push("release") }),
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
  const call = (call: number, kind: string, payload: unknown = {}) =>
    send({
      type: "event",
      topic: "plugin.call",
      seq: call,
      data: { call, kind, from: { principal: { kind: "localShell" } }, deadline: 5000, payload },
    });
  return { daemon, send, next, call, exits, done };
}

Deno.test("a host says ready, activates, then lets calls through", async () => {
  const fixture: Fixture = { events: [] };
  const h = host(fixture);
  const ready = await h.next();
  assertEquals([ready.method, ready.params], ["host.ready", { sdk: "1.0.0-dev" }]);
  await h.send({
    type: "response",
    id: ready.id,
    result: { plugin: { id: "dev.example.t", version: "1.0.0", dataDir: "/d" } },
  });
  await until(() => !!fixture.release);
  // A command while activate is still running waits for it.
  await h.call(5, "command", { name: "probe" });
  await tick();
  assertEquals(fixture.events.some((e) => e.startsWith("command")), false);
  fixture.release!();
  const reply = await h.next();
  assertEquals([reply.method, reply.params], ["host.reply", { call: 5, result: { stdout: "", code: 0 } }]);
  assertEquals(fixture.events, [
    'activate {"plugin":{"id":"dev.example.t","version":"1.0.0","dataDir":"/d"}}',
    "activated",
    'command {"name":"probe"}',
  ]);
  // check and stop are core's: the definition's check and deactivate answer them.
  await h.call(6, "check");
  assertEquals((await h.next()).params, { call: 6, result: { ok: true, message: "fine" } });
  await h.call(7, "stop", { reason: "idle" });
  assertEquals((await h.next()).params, { call: 7, result: {} });
  assertEquals(fixture.events.slice(-2), ["deactivate idle", "release"]);
  // The daemon closes the host's stdin: the host ends, cleanly.
  await h.daemon.close();
  await h.done;
  assertEquals(h.exits, [0]);
});

Deno.test("an activate that throws ends the host with a failure", async () => {
  const fixture: Fixture = { events: [], fail: true };
  const h = host(fixture);
  const ready = await h.next();
  await h.send({ type: "response", id: ready.id, result: { plugin: { id: "x.y", version: "1.0.0", dataDir: "/d" } } });
  await h.done;
  assertEquals(h.exits, [1]);
});

Deno.test("a broken frame ends the host with a failure", async () => {
  const h = host({ events: [] });
  await h.next();
  await h.daemon.write(new Uint8Array([0, 0, 0, 1, 9]));
  await h.done;
  assertEquals(h.exits, [1]);
});
