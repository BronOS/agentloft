import { assertEquals, assertRejects } from "./assert.ts";
import {
  ABORT,
  CREDIT,
  encode,
  END,
  type Frame,
  FrameReader,
  Link,
  LinkError,
  MAX_CHUNK,
  MAX_STREAMS,
  StreamAborted,
  Streams,
  UNCLAIMED_MS,
  Writer,
} from "../src/link.ts";

/** A pipe in memory: what one side writes, the other reads, in pieces of the given size. */
function pipe(piece = 1 << 30): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (let i = 0; i < chunk.length; i += piece) controller.enqueue(chunk.slice(i, i + piece));
    },
  });
  return { readable, writable };
}

async function readAll(r: FrameReader): Promise<Frame[]> {
  const out: Frame[] = [];
  for (let f = await r.next(); f; f = await r.next()) out.push(f);
  return out;
}

function fromBytes(bytes: Uint8Array, piece = 1 << 30): FrameReader {
  return new FrameReader(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += piece) c.enqueue(bytes.slice(i, i + piece));
        c.close();
      },
    }),
  );
}

Deno.test("frames survive any split of the pipe", async () => {
  const frames: Frame[] = [
    { kind: "json", text: '{"type":"request","id":1,"method":"host.ready","params":{}}' },
    { kind: "bytes", stream: 3, flags: 0, data: new Uint8Array([0, 255, 10, 13]) },
    { kind: "bytes", stream: 3, flags: END, data: new Uint8Array(0) },
    { kind: "bytes", stream: 5, flags: 0, data: new Uint8Array(MAX_CHUNK).fill(42) },
    { kind: "credit", stream: 2, bytes: 65536 },
    { kind: "ping" },
    { kind: "pong" },
  ];
  const wire = new Uint8Array(frames.flatMap((f) => [...encode(f)]));
  for (const piece of [1, 7, 4096, 1 << 30]) {
    assertEquals(await readAll(fromBytes(wire, piece)), frames);
  }
});

Deno.test("a frame that breaks the rules breaks the link", async () => {
  const raw = (len: number, rest: number[]) => {
    const b = new Uint8Array(4 + rest.length);
    new DataView(b.buffer).setUint32(0, len);
    b.set(rest, 4);
    return b;
  };
  await assertRejects(() => readAll(fromBytes(raw(0, []))), LinkError);
  await assertRejects(() => readAll(fromBytes(raw(5 * 1024 * 1024, []))), LinkError);
  await assertRejects(() => readAll(fromBytes(raw(100, [0, 1, 2]))), LinkError, "inside a frame");
  await assertRejects(() => readAll(fromBytes(raw(1, [9]))), LinkError, "unknown kind");
  await assertRejects(() => readAll(fromBytes(raw(2, [3, 0]))), LinkError);
  await assertRejects(() => readAll(fromBytes(raw(3, [0, 0xff, 0xfe]))), LinkError, "UTF-8");
});

/** Two links back to back, as host and daemon would be (the "daemon" here is a second Link: its stream ids would be
 * odd too, so only the host's side is driven through its API, and the other side's frames are written by hand). */
function wired() {
  const toHost = pipe(1000);
  const fromHost = pipe(1000);
  const host = new Link(toHost.readable, fromHost.writable);
  const daemonOut = new Writer(toHost.writable);
  const daemonIn = new FrameReader(fromHost.readable);
  const json: string[] = [];
  const running = host.run((t) => json.push(t));
  return { host, daemonOut, daemonIn, json, running };
}

Deno.test("the host answers pings and hands JSON on", async () => {
  const w = wired();
  w.daemonOut.control({ kind: "ping" });
  w.daemonOut.control({ kind: "json", text: "{}" });
  assertEquals(await w.daemonIn.next(), { kind: "pong" });
  while (!w.json.length) await new Promise((r) => setTimeout(r, 1));
  assertEquals(w.json, ["{}"]);
  w.daemonOut.close();
  await w.running;
});

Deno.test("a daemon stream arrives whole, and reading hands credit back", async () => {
  const w = wired();
  const total = 600 * 1024;
  const data = new Uint8Array(total).map((_, i) => i % 251);
  const reader = w.host.streams.read(2).getReader();
  // The daemon sends what its credit allows, then waits for credit frames.
  const daemon = (async () => {
    let sent = 0;
    let credit = CREDIT;
    while (sent < total) {
      while (credit === 0) {
        const f = await w.daemonIn.next();
        if (f?.kind === "credit") credit += f.bytes;
      }
      const n = Math.min(credit, MAX_CHUNK, total - sent);
      await w.daemonOut.bulk({ kind: "bytes", stream: 2, flags: 0, data: data.subarray(sent, sent + n) });
      sent += n;
      credit -= n;
    }
    await w.daemonOut.bulk({ kind: "bytes", stream: 2, flags: END, data: new Uint8Array(0) });
  })();
  const got = new Uint8Array(total);
  let at = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    got.set(r.value, at);
    at += r.value.length;
  }
  await daemon;
  assertEquals(at, total);
  assertEquals(got.every((b, i) => b === data[i]), true);
  w.daemonOut.close();
  await w.running;
});

Deno.test("bytes past a stream's credit break the link", async () => {
  const w = wired();
  w.daemonOut.control({ kind: "bytes", stream: 4, flags: 0, data: new Uint8Array(MAX_CHUNK) });
  w.daemonOut.control({ kind: "bytes", stream: 4, flags: 0, data: new Uint8Array(1) });
  await assertRejects(() => w.running, LinkError, "credit");
});

Deno.test("a host stream waits for credit and stops on the daemon's abort", async () => {
  const w = wired();
  const { id, stream } = w.host.streams.write();
  assertEquals(id % 2, 1);
  const writer = stream.getWriter();
  const write = writer.write(new Uint8Array(300 * 1024));
  // Exactly the credit's worth arrives; nothing more until credit comes back.
  let got = 0;
  while (got < CREDIT) {
    const f = await w.daemonIn.next();
    if (f?.kind === "bytes") got += f.data.length;
  }
  assertEquals(got, CREDIT);
  w.daemonOut.control({ kind: "bytes", stream: id, flags: ABORT, data: new Uint8Array(0) });
  await assertRejects(() => write, StreamAborted);
  w.daemonOut.close();
  await w.running;
});

Deno.test("at most 32 streams each way", async () => {
  const w = wired();
  for (let i = 0; i < MAX_STREAMS; i++) w.host.streams.write();
  let threw = false;
  try {
    w.host.streams.write();
  } catch (e) {
    threw = e instanceof RangeError;
  }
  assertEquals(threw, true);
  for (let i = 0; i <= MAX_STREAMS; i++) {
    w.daemonOut.control({ kind: "bytes", stream: 2 * (i + 1), flags: 0, data: new Uint8Array(1) });
  }
  // The 33rd is aborted back; the link goes on.
  const past = 2 * (MAX_STREAMS + 1);
  for (let f = await w.daemonIn.next();; f = await w.daemonIn.next()) {
    if (f?.kind === "bytes" && f.stream === past) {
      assertEquals(f.flags, ABORT);
      break;
    }
  }
  w.daemonOut.close();
  await w.running;
});

Deno.test("the link ending aborts every stream", async () => {
  const w = wired();
  const reader = w.host.streams.read(6).getReader();
  w.daemonOut.close();
  await w.running;
  await assertRejects(() => reader.read(), StreamAborted);
});

/** The host's streams alone, with what they send and a clock of the test's. */
function streamsAlone() {
  const sent: Frame[] = [];
  const out = { control: (f: Frame) => sent.push(f), bulk: (f: Frame) => Promise.resolve(void sent.push(f)) };
  const clock = { now: 1_000 };
  const s = new Streams(out as unknown as Writer, () => clock.now);
  const aborts = () =>
    sent.filter((f) => f.kind === "bytes" && f.flags === ABORT).map((f) => (f as { stream: number }).stream);
  return { s, sent, clock, aborts };
}

async function text(r: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(new Uint8Array(await new Response(r).arrayBuffer()));
}

const bytesOf = (t: string) => new TextEncoder().encode(t);

Deno.test("stream ids may arrive out of order; a closed one stays closed", async () => {
  const { s } = streamsAlone();
  s.bytes(4, END, bytesOf("four"));
  s.bytes(2, END, bytesOf("two"));
  assertEquals(await text(s.read(2)), "two");
  const early = s.read(0);
  s.bytes(0, END, bytesOf("zero"));
  assertEquals(await text(early), "zero");
  s.bytes(2, 0, bytesOf("late"));
  let threw = false;
  try {
    s.read(2);
  } catch (e) {
    threw = e instanceof RangeError;
  }
  assertEquals(threw, true, "read already, and over");
  assertEquals(await text(s.read(4)), "four");
});

Deno.test("an aborted stream frees its place, and one past the cap is aborted back", async () => {
  const { s, aborts } = streamsAlone();
  for (let i = 0; i < 2 * MAX_STREAMS; i++) s.bytes(2 * i, ABORT, new Uint8Array(0));
  await assertRejects(() => s.read(0).getReader().read(), StreamAborted);
  const base = 4 * MAX_STREAMS;
  for (let i = 0; i < MAX_STREAMS; i++) s.bytes(base + 2 * i, 0, new Uint8Array(1));
  const past = base + 2 * MAX_STREAMS;
  s.bytes(past, 0, new Uint8Array(1));
  assertEquals(aborts(), [past], "told the daemon, and the link goes on");
});

Deno.test("bytes the daemon sent that nobody claims are dropped after a while, telling the daemon", async () => {
  const { s, clock, aborts } = streamsAlone();
  s.bytes(2, 0, bytesOf("early"));
  s.sweep();
  assertEquals(aborts(), [], "kept for a while");
  clock.now += UNCLAIMED_MS;
  s.sweep();
  assertEquals(aborts(), [2]);
  await assertRejects(() => s.read(2).getReader().read(), StreamAborted);
  // A claim before the sweep gets what came early.
  s.bytes(4, END, bytesOf("all"));
  assertEquals(await text(s.read(4)), "all");
  s.close();
});
