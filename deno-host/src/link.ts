// The host link, Deno's side (ADR 0024): frames on the host's own stdin and stdout. The daemon's side is
// daemon/src/plugins/link.rs; both read the same frames:
//
//   u32 big-endian length (of what follows), u8 kind, payload
//   0 JSON    UTF-8, at most MAX_JSON
//   1 bytes   u32 stream, u8 flags (1 end, 2 abort), at most MAX_CHUNK bytes of data
//   2 credit  u32 stream, u32 bytes: the reader read that many more bytes
//   3 ping, 4 pong: no payload
//
// Stream ids are odd from the host and even from the daemon, given in order (their first frames may still come in any
// order: an id is over once it closed). A stream may have CREDIT bytes in flight until its reader hands credit back;
// at most MAX_STREAMS are open each way (one more is aborted back); bytes nobody claims go after UNCLAIMED_MS. Stdout is the link, so nothing else may
// write to it (main.ts sends console to stderr first).

export const MAX_JSON = 4 * 1024 * 1024;
export const MAX_CHUNK = 256 * 1024;
export const CREDIT = 256 * 1024;
export const MAX_STREAMS = 32;
/** Bytes the daemon sent that nobody claimed are dropped (an abort back) after this long, as the daemon does. */
export const UNCLAIMED_MS = 10_000;
/** How far below the daemon's newest id one may still open: far more than can be open or starting at once. */
const ID_WINDOW = 4096;
export const END = 1;
export const ABORT = 2;

const KIND_JSON = 0;
const KIND_BYTES = 1;
const KIND_CREDIT = 2;
const KIND_PING = 3;
const KIND_PONG = 4;
const MAX_LENGTH = 1 + Math.max(MAX_JSON, MAX_CHUNK + 5);

export type Frame =
  | { kind: "json"; text: string }
  | { kind: "bytes"; stream: number; flags: number; data: Uint8Array }
  | { kind: "credit"; stream: number; bytes: number }
  | { kind: "ping" }
  | { kind: "pong" };

/** The link is broken: a frame the other side should never have sent, or the pipe ended inside one. */
export class LinkError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encode(frame: Frame): Uint8Array {
  let kind: number;
  let payload: Uint8Array;
  switch (frame.kind) {
    case "json":
      kind = KIND_JSON;
      payload = encoder.encode(frame.text);
      break;
    case "bytes": {
      kind = KIND_BYTES;
      payload = new Uint8Array(5 + frame.data.length);
      const view = new DataView(payload.buffer);
      view.setUint32(0, frame.stream);
      view.setUint8(4, frame.flags);
      payload.set(frame.data, 5);
      break;
    }
    case "credit": {
      kind = KIND_CREDIT;
      payload = new Uint8Array(8);
      const view = new DataView(payload.buffer);
      view.setUint32(0, frame.stream);
      view.setUint32(4, frame.bytes);
      break;
    }
    case "ping":
      kind = KIND_PING;
      payload = new Uint8Array(0);
      break;
    case "pong":
      kind = KIND_PONG;
      payload = new Uint8Array(0);
      break;
  }
  const out = new Uint8Array(5 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length + 1);
  out[4] = kind;
  out.set(payload, 5);
  return out;
}

function decode(kind: number, payload: Uint8Array): Frame {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  switch (kind) {
    case KIND_JSON:
      if (payload.length > MAX_JSON) throw new LinkError(`a JSON frame of ${payload.length} bytes`);
      try {
        return { kind: "json", text: decoder.decode(payload) };
      } catch {
        throw new LinkError("a JSON frame that is not UTF-8");
      }
    case KIND_BYTES: {
      if (payload.length < 5) throw new LinkError("a short bytes frame");
      const flags = view.getUint8(4);
      if (flags & ~(END | ABORT)) throw new LinkError(`unknown flags ${flags}`);
      if (payload.length - 5 > MAX_CHUNK) throw new LinkError("a chunk above its size");
      return { kind: "bytes", stream: view.getUint32(0), flags, data: payload.subarray(5) };
    }
    case KIND_CREDIT:
      if (payload.length !== 8) throw new LinkError("a malformed credit frame");
      return { kind: "credit", stream: view.getUint32(0), bytes: view.getUint32(4) };
    case KIND_PING:
    case KIND_PONG:
      if (payload.length !== 0) throw new LinkError("a ping or pong with a payload");
      return { kind: kind === KIND_PING ? "ping" : "pong" };
    default:
      throw new LinkError(`a frame of unknown kind ${kind}`);
  }
}

/** Reads frames from a byte stream, whatever pieces it arrives in. */
export class FrameReader {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buf = new Uint8Array(0);

  constructor(readable: ReadableStream<Uint8Array>) {
    this.#reader = readable.getReader();
  }

  /** The next frame; null when the pipe ends between frames. */
  async next(): Promise<Frame | null> {
    if (!(await this.#fill(4))) {
      if (this.#buf.length === 0) return null;
      throw new LinkError("the link ended inside a frame");
    }
    const len = new DataView(this.#buf.buffer, this.#buf.byteOffset, 4).getUint32(0);
    if (len === 0 || len > MAX_LENGTH) throw new LinkError(`a frame of ${len} bytes`);
    if (!(await this.#fill(4 + len))) throw new LinkError("the link ended inside a frame");
    const kind = this.#buf[4];
    const payload = this.#buf.slice(5, 4 + len);
    this.#buf = this.#buf.subarray(4 + len);
    return decode(kind, payload);
  }

  async #fill(n: number): Promise<boolean> {
    while (this.#buf.length < n) {
      const { value, done } = await this.#reader.read();
      if (done) return false;
      const joined = new Uint8Array(this.#buf.length + value.length);
      joined.set(this.#buf);
      joined.set(value, this.#buf.length);
      this.#buf = joined;
    }
    return true;
  }
}

/** Where frames go out: control frames ahead of bulk bytes, one writer. */
export class Writer {
  #writer: WritableStreamDefaultWriter<Uint8Array>;
  #control: Uint8Array[] = [];
  #bulk: { bytes: Uint8Array; sent: () => void; failed: (e: unknown) => void }[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  readonly done: Promise<void>;

  constructor(writable: WritableStream<Uint8Array>) {
    this.#writer = writable.getWriter();
    this.done = this.#run();
  }

  /** Queues a control frame (JSON, credit, ping, pong, aborts). */
  control(frame: Frame): void {
    if (this.#closed) return;
    this.#control.push(encode(frame));
    this.#wake?.();
  }

  /** Queues a bulk frame; resolves once it is written, so a sender never runs far ahead of the pipe. */
  bulk(frame: Frame): Promise<void> {
    if (this.#closed) return Promise.reject(new LinkError("the link has ended"));
    return new Promise((sent, failed) => {
      this.#bulk.push({ bytes: encode(frame), sent, failed });
      this.#wake?.();
    });
  }

  /** Ends the link's output after what is queued. */
  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async #run(): Promise<void> {
    try {
      while (true) {
        const control = this.#control.shift();
        if (control) {
          await this.#writer.write(control);
          continue;
        }
        const bulk = this.#bulk.shift();
        if (bulk) {
          await this.#writer.write(bulk.bytes);
          bulk.sent();
          continue;
        }
        if (this.#closed) break;
        await new Promise<void>((wake) => (this.#wake = wake));
        this.#wake = null;
      }
      await this.#writer.close();
    } catch (e) {
      this.#closed = true;
      for (const b of this.#bulk.splice(0)) b.failed(e);
    }
  }
}

/** A stream was cancelled by the other side, or the link ended under it. */
export class StreamAborted extends Error {
  constructor() {
    super("the stream was aborted");
  }
}

type Incoming = {
  opened: number;
  credit: number;
  queue: Uint8Array[];
  ended: boolean;
  aborted: boolean;
  claimed: boolean;
  wake: (() => void) | null;
};

/** The host's streams: those the daemon sends (even ids) and those the host sends (odd ids). */
export class Streams {
  #out: Writer;
  #now: () => number;
  #incoming = new Map<number, Incoming>();
  #outgoing = new Map<number, { credit: number; aborted: boolean; wake: (() => void) | null }>();
  #next = 1;
  /** The daemon's ids that closed here, within ID_WINDOW of its newest: bytes for one are late and dropped. Its ids
   * are given in order, but their first frames may come in any order. `true`: it ended unclaimed by an abort, so a
   * read still gets that abort. */
  #closedIds = new Map<number, boolean>();
  #newest = -1;
  #sweepTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(out: Writer, now: () => number = Date.now) {
    this.#out = out;
    this.#now = now;
  }

  /** A bytes frame from the daemon. Throws LinkError for one it should never have sent. */
  bytes(stream: number, flags: number, data: Uint8Array): void {
    if (stream % 2 === 1) {
      // One of the host's own streams: only the daemon cancelling it.
      if (flags !== ABORT || data.length) throw new LinkError(`stream ${stream}: an id of the host`);
      const s = this.#outgoing.get(stream);
      if (s) {
        s.aborted = true;
        this.#outgoing.delete(stream);
        s.wake?.();
      }
      return;
    }
    let s = this.#incoming.get(stream);
    if (!s) {
      if (this.#closed || this.#late(stream)) return;
      if (this.#incoming.size >= MAX_STREAMS) {
        // One too many: the daemon is told it was aborted (its call fails), the link goes on.
        this.#closeIncoming(stream, true);
        if (!(flags & ABORT)) this.#out.control({ kind: "bytes", stream, flags: ABORT, data: new Uint8Array(0) });
        return;
      }
      s = this.#add(stream);
      this.#armSweep();
    }
    if (s.aborted) return;
    if (s.ended) throw new LinkError(`stream ${stream}: bytes after its end`);
    if (data.length > s.credit) throw new LinkError(`stream ${stream}: bytes past its credit`);
    s.credit -= data.length;
    if (data.length) s.queue.push(data.slice());
    if (flags & ABORT) s.aborted = true;
    if (flags & (ABORT | END)) s.ended = true;
    // Aborted before anyone read it: over, its place freed (a read gets the abort).
    if (s.aborted && !s.claimed) this.#closeIncoming(stream, true);
    s.wake?.();
  }

  /** A credit frame from the daemon. */
  credit(stream: number, bytes: number): void {
    if (stream % 2 === 0) throw new LinkError(`stream ${stream}: credit for the daemon's own stream`);
    const s = this.#outgoing.get(stream);
    if (!s) return;
    if (bytes > CREDIT - s.credit) throw new LinkError(`stream ${stream}: credit never used`);
    s.credit += bytes;
    s.wake?.();
  }

  #add(stream: number): Incoming {
    const s: Incoming = {
      opened: this.#now(),
      credit: CREDIT,
      queue: [],
      ended: false,
      aborted: false,
      claimed: false,
      wake: null,
    };
    this.#incoming.set(stream, s);
    this.#seen(stream);
    return s;
  }

  #seen(stream: number): void {
    this.#newest = Math.max(this.#newest, stream);
    const floor = this.#newest - ID_WINDOW;
    for (const id of this.#closedIds.keys()) if (id < floor) this.#closedIds.delete(id);
  }

  /** Whether `stream` (not open) is over: closed here, or too far below the newest to be new. */
  #late(stream: number): boolean {
    return this.#closedIds.has(stream) || stream < this.#newest - ID_WINDOW;
  }

  #closeIncoming(stream: number, abortedUnclaimed: boolean): void {
    this.#incoming.delete(stream);
    this.#closedIds.set(stream, abortedUnclaimed);
    this.#seen(stream);
  }

  /** Drops what the daemon sent that nobody read within UNCLAIMED_MS, telling it (its writer waits for credit). */
  sweep(): void {
    const now = this.#now();
    for (const [stream, s] of [...this.#incoming]) {
      if (s.claimed || now - s.opened < UNCLAIMED_MS) continue;
      this.#closeIncoming(stream, true);
      this.#out.control({ kind: "bytes", stream, flags: ABORT, data: new Uint8Array(0) });
    }
  }

  /** A sweep while anything is unclaimed; the timer never keeps the host alive. */
  #armSweep(): void {
    if (this.#sweepTimer !== undefined || this.#closed) return;
    const timer = setTimeout(() => {
      this.#sweepTimer = undefined;
      this.sweep();
      if ([...this.#incoming.values()].some((s) => !s.claimed)) this.#armSweep();
    }, UNCLAIMED_MS);
    Deno.unrefTimer(timer);
    this.#sweepTimer = timer;
  }

  /** The bytes of a stream the daemon sends (an id it named in a message). Reading hands credit back. */
  read(stream: number): ReadableStream<Uint8Array> {
    if (stream % 2 === 1) throw new RangeError(`stream ${stream} is the host's own`);
    let s = this.#incoming.get(stream);
    if (!s) {
      if (this.#closedIds.get(stream) === true) {
        // Aborted before anyone read it: the read gets that abort, once.
        this.#closedIds.set(stream, false);
        return new ReadableStream<Uint8Array>({ start: (c) => c.error(new StreamAborted()) });
      }
      if (this.#closed || this.#late(stream) || this.#incoming.size >= MAX_STREAMS) {
        throw new RangeError(`stream ${stream} cannot be read`);
      }
      s = this.#add(stream);
    }
    if (s.claimed) throw new RangeError(`stream ${stream} is read already`);
    s.claimed = true;
    const entry = s;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        while (!entry.queue.length && !entry.ended) {
          await new Promise<void>((wake) => (entry.wake = wake));
          entry.wake = null;
        }
        const chunk = entry.queue.shift();
        if (chunk) {
          controller.enqueue(chunk);
          if (!entry.ended) {
            entry.credit += chunk.length;
            this.#out.control({ kind: "credit", stream, bytes: chunk.length });
          }
          return;
        }
        if (this.#incoming.get(stream) === entry) this.#closeIncoming(stream, false);
        if (entry.aborted) controller.error(new StreamAborted());
        else controller.close();
      },
      cancel: () => {
        const open = this.#incoming.get(stream) === entry;
        if (open) this.#closeIncoming(stream, false);
        if (open && !entry.ended) {
          this.#out.control({ kind: "bytes", stream, flags: ABORT, data: new Uint8Array(0) });
        }
      },
    }, { highWaterMark: 0 });
  }

  /** Opens a stream to the daemon; throws a RangeError past MAX_STREAMS. */
  write(): { id: number; stream: WritableStream<Uint8Array> } {
    if (this.#closed) throw new RangeError("the link has ended");
    if (this.#outgoing.size >= MAX_STREAMS) throw new RangeError("too many open streams");
    const id = this.#next;
    this.#next += 2;
    const s = { credit: CREDIT, aborted: false, wake: null as (() => void) | null };
    this.#outgoing.set(id, s);
    const room = async () => {
      while (!s.aborted && s.credit === 0) {
        await new Promise<void>((wake) => (s.wake = wake));
        s.wake = null;
      }
      if (s.aborted) throw new StreamAborted();
    };
    const stream = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        let data = chunk;
        while (data.length) {
          await room();
          const n = Math.min(s.credit, data.length, MAX_CHUNK);
          s.credit -= n;
          await this.#out.bulk({ kind: "bytes", stream: id, flags: 0, data: data.subarray(0, n) });
          data = data.subarray(n);
        }
      },
      close: async () => {
        if (s.aborted) throw new StreamAborted();
        this.#outgoing.delete(id);
        await this.#out.bulk({ kind: "bytes", stream: id, flags: END, data: new Uint8Array(0) });
      },
      abort: () => {
        if (this.#outgoing.delete(id) && !s.aborted) {
          this.#out.control({ kind: "bytes", stream: id, flags: ABORT, data: new Uint8Array(0) });
        }
      },
    });
    return { id, stream };
  }

  /** The link ended: every reader errors, every writer stops. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#sweepTimer);
    this.#sweepTimer = undefined;
    for (const s of this.#incoming.values()) {
      s.aborted = true;
      s.ended = true;
      s.wake?.();
    }
    for (const s of this.#outgoing.values()) {
      s.aborted = true;
      s.wake?.();
    }
    this.#outgoing.clear();
  }
}

/** One end of a link: frames in from `readable`, out to `writable`; JSON goes to `onJson`, pings are answered. */
export class Link {
  readonly writer: Writer;
  readonly streams: Streams;
  #reader: FrameReader;

  constructor(readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>) {
    this.writer = new Writer(writable);
    this.streams = new Streams(this.writer);
    this.#reader = new FrameReader(readable);
  }

  send(text: string): void {
    if (encoder.encode(text).length > MAX_JSON) throw new RangeError("a message above the link's cap");
    this.writer.control({ kind: "json", text });
  }

  /** Reads until the pipe ends (resolves) or breaks (rejects with a LinkError). */
  async run(onJson: (text: string) => void): Promise<void> {
    try {
      while (true) {
        const frame = await this.#reader.next();
        if (!frame) return;
        switch (frame.kind) {
          case "json":
            onJson(frame.text);
            break;
          case "ping":
            this.writer.control({ kind: "pong" });
            break;
          case "pong":
            break;
          case "bytes":
            this.streams.bytes(frame.stream, frame.flags, frame.data);
            break;
          case "credit":
            this.streams.credit(frame.stream, frame.bytes);
            break;
        }
      }
    } finally {
      this.streams.close();
    }
  }
}
