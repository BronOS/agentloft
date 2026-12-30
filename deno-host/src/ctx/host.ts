// What the ctx facade needs from the host's runtime core (deno-host/src/rpc.ts) and how it shares work between the
// namespaces. The facade holds no rule of the app: the daemon checks every call. It only shapes calls, fails early
// with clear errors, and releases what the plugin registered when it stops.

import { AgentloftError, type ErrorCode } from "../../../sdk/src/plugin/errors.ts";
import type { CallOptions, Json, Registration } from "../../../sdk/src/plugin/base.ts";
import type { PluginInfo, ProjectInfo } from "../../../sdk/src/plugin/ctx.ts";
import type { From, ProjectId } from "../../../sdk/src/plugin/from.ts";
import type { From as WireFrom, HostReadyResult } from "../../../sdk/src/plugin.gen.ts";

/** The runtime core, as rpc.ts offers it. */
export interface Rpc {
  /** Calls a host method; adds `for` from the async context of the handler running, if any. Rejects with the wire error. */
  call(method: string, params: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  /** The signals of one subscription, in order. Signals that arrive before this is called are held for it. */
  onSignal(sub: number, listener: (data: unknown) => void): Disposable;
  /**
   * The one handler of a `plugin.call` kind. Its `From` is the async context of everything it awaits; its signal
   * aborts on `abort` and at the call's deadline. What it returns is the reply; what it throws, the error.
   */
  handle(
    kind: string,
    handler: (payload: unknown, from: WireFrom | undefined, signal: AbortSignal) => unknown,
  ): Disposable;
  current(): WireFrom | null;
  readonly streams: {
    read(id: number): ReadableStream<Uint8Array>;
    /** A new stream to the daemon, by an id of the host's own, which the call it belongs to names. */
    write(): { id: number; stream: WritableStream<Uint8Array> };
  };
}

/** What the host knows at start: `host.ready`'s answer, the manifest's command names included. */
/** `host.ready`'s answer, as the runtime core passes it (the commands may be left out). */
export type HostInfo = Omit<HostReadyResult, "commands"> & { readonly commands?: readonly string[] };

/** The same, with the ids branded: they are the daemon's. */
export interface KnownInfo {
  readonly plugin: Omit<PluginInfo, "sdk">;
  readonly project?: ProjectInfo;
  /** The manifest's commands (in `host.ready`'s answer); a name off it is refused before the daemon is asked. */
  readonly commands?: readonly string[];
}

const CODES: readonly string[] = ["refused", "badParams", "limited", "failed", "timeout", "cancelled", "unavailable"];
export const MAX_TIMEOUT = 60_000;
/** `oauth.authorize` waits for a person to sign in: up to 5 min. */
export const MAX_AUTHORIZE = 5 * 60_000;
/** `net.server`: a model may think for a while. */
export const MAX_SERVER = 2 * 60_000;
/** Bytes up to this travel inline (base64 in a JSON frame); more go as a stream on the link. */
export const INLINE_BYTES = 1024 * 1024;

/** A wire error, or anything thrown, as an `AgentloftError`; a code this version does not know is `failed`. */
export function toError(e: unknown): AgentloftError {
  if (AgentloftError.is(e)) return e;
  if (e !== null && typeof e === "object" && typeof (e as { code?: unknown }).code === "string") {
    const w = e as { code: string; message?: unknown; reason?: unknown; retryMs?: unknown };
    const known = CODES.includes(w.code);
    const init: { reason?: string; retryMs?: number } = {};
    const reason = known ? w.reason : w.code;
    if (typeof reason === "string") init.reason = reason;
    if (typeof w.retryMs === "number") init.retryMs = w.retryMs;
    return new AgentloftError((known ? w.code : "failed") as ErrorCode, String(w.message ?? w.code), init);
  }
  return new AgentloftError("failed", e instanceof Error ? e.message : String(e));
}

export function bad(message: string): AgentloftError {
  return new AgentloftError("badParams", message);
}

/** The `From` of a call made for someone. Only the daemon's own calls (a timer, a stop) come without one, so a call
 * that hands a `From` to the plugin and has none is refused before it reaches the plugin. */
/** The wire's `From` as the plugin sees it: the ids are the daemon's, so the brands are only a type. */
export function branded(from: WireFrom): From;
export function branded(from: WireFrom | undefined): From | undefined;
export function branded(from: WireFrom | null): From | null;
export function branded(from: WireFrom | null | undefined): From | null | undefined {
  return from as From | null | undefined;
}

export function needFrom(from: From | undefined, kind: string): From {
  if (from === undefined) {
    throw new AgentloftError("failed", `a ${kind} call came without who asked`, { reason: "noFrom" });
  }
  return from;
}

/** Everything a namespace needs: the core, what is known, and the list of what to release at stop. */
export class Host {
  readonly rpc: Rpc;
  readonly info: KnownInfo;
  #live = new Set<() => void>();
  #stopped = false;

  constructor(rpc: Rpc, info: HostInfo) {
    this.rpc = rpc;
    this.info = info as KnownInfo;
  }

  /** A call with the options checked: a deadline above its limit is refused here, as the daemon would. */
  async call<T>(method: string, params: Record<string, unknown>, options?: CallOptions, max = MAX_TIMEOUT): Promise<T> {
    if (this.#stopped) throw new AgentloftError("cancelled", "the plugin is stopping", { reason: "stopping" });
    const o: { signal?: AbortSignal; timeoutMs?: number } = {};
    if (options?.timeoutMs !== undefined) {
      const ms = options.timeoutMs;
      if (!Number.isInteger(ms) || ms <= 0 || ms > max) {
        throw bad(`timeoutMs must be a whole number of milliseconds from 1 to ${max}`);
      }
      o.timeoutMs = ms;
    }
    if (options?.signal !== undefined) {
      if (options.signal.aborted) throw new AgentloftError("cancelled", `${method} was aborted before it started`);
      o.signal = options.signal;
    }
    try {
      return (await this.rpc.call(method, clean(params), o)) as T;
    } catch (e) {
      throw toError(e);
    }
  }

  /** A registration that ends at stop, or when disposed. `end` runs once. */
  register(end: () => void): Registration {
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      this.#live.delete(once);
      end();
    };
    this.#live.add(once);
    return { dispose: once, [Symbol.dispose]: once };
  }

  /**
   * A daemon-side subscription: listen first, then the signals of `sub`; disposing it tells the daemon. `ended()`
   * stops listening without telling it, for a watch the daemon itself ended.
   */
  subscribe(sub: number, listener: (data: unknown) => void): Registration & { ended(): void } {
    const on = this.rpc.onSignal(sub, listener);
    let told = false;
    const reg = this.register(() => {
      on[Symbol.dispose]();
      if (!told && !this.#stopped) this.rpc.call("host.unwatch", { sub }).catch(() => {});
    });
    return Object.assign(reg, {
      ended: () => {
        told = true;
        reg.dispose();
      },
    });
  }

  /** The project a call is for: the one named, else a project-scoped plugin's own. */
  project(named?: ProjectId): ProjectId | undefined {
    return named ?? this.info.project?.id;
  }

  /** At stop: every registration ends; the daemon ends its side with the host, so nothing is sent. */
  release(): void {
    this.#stopped = true;
    for (const end of [...this.#live]) end();
  }

  get stopped(): boolean {
    return this.#stopped;
  }
}

/** Drops `undefined` fields, so an option left out is absent on the wire, not `null`. */
export function clean(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
}

/** Calls each handler; one that throws is logged and does not stop the others. */
export class Handlers<T extends unknown[]> {
  #all = new Set<(...args: T) => unknown>();
  readonly host: Host;
  constructor(host: Host) {
    this.host = host;
  }
  add(fn: (...args: T) => unknown): Registration {
    this.#all.add(fn);
    return this.host.register(() => this.#all.delete(fn));
  }
  get size(): number {
    return this.#all.size;
  }
  emit(...args: T): void {
    for (const fn of [...this.#all]) {
      try {
        const r = fn(...args);
        if (r instanceof Promise) r.catch((e: unknown) => logError(e));
      } catch (e) {
        logError(e);
      }
    }
  }
}

export function logError(e: unknown): void {
  console.error(`error ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
}

export function encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function decode(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Reads a stream to its end, refusing past `max` bytes (caps refuse, never cut). */
export async function drain(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new AgentloftError("limited", `more than ${max} bytes`, { reason: "tooBig" });
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Bytes inline or by stream, as the daemon sent them. */
export async function bytesOf(
  host: Host,
  answer: { bytes?: string; stream?: number },
  max: number,
): Promise<Uint8Array> {
  if (typeof answer.bytes === "string") return decode(answer.bytes);
  if (typeof answer.stream === "number") return await drain(host.rpc.streams.read(answer.stream), max);
  return new Uint8Array(0);
}

/** Bytes to send: inline when small, else on a stream the host writes. */
// deno-lint-ignore require-await -- async so a throw opening the stream rejects, as every ctx call does
export async function sendBytes(host: Host, data: Uint8Array): Promise<{ bytes: string } | { stream: number }> {
  if (data.length <= INLINE_BYTES) return { bytes: encode(data) };
  const { id, stream } = host.rpc.streams.write();
  const writer = stream.getWriter();
  void (async () => {
    try {
      for (let i = 0; i < data.length; i += 256 * 1024) await writer.write(data.subarray(i, i + 256 * 1024));
      await writer.close();
    } catch (e) {
      await writer.abort(e).catch(() => {});
    }
  })();
  return { stream: id };
}

/** A post to a page: JSON, at most 1 MiB, no top-level key starting with `$` (core's). Checked before it is sent. */
export const MAX_MESSAGE = 1024 * 1024;
export function checkMessage(data: Json): void {
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    for (const k of Object.keys(data)) {
      if (k.startsWith("$")) throw bad(`the key "${k}" is core's: a top-level key may not start with $`);
    }
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(data);
  } catch {
    throw bad("the message is not JSON");
  }
  if (text === undefined) throw bad("the message is not JSON");
  if (utf8(text).length > MAX_MESSAGE) {
    throw new AgentloftError("limited", "a message is at most 1 MiB", { reason: "tooBig" });
  }
}

// Signals. Every watch's first signal is `{ snapshot }`, then `{ change }` (a watch of a list sends `{ snapshot }` again
// on each change); `files.watch` starts with `{ ready }` instead. A handle's outcome comes as `{ closed }`, `{ ended }`
// or `{ exit }` on the subscription its open answered with.

export interface Signal {
  readonly snapshot?: unknown;
  readonly change?: unknown;
  readonly ready?: unknown;
  readonly closed?: unknown;
  readonly ended?: unknown;
  readonly exit?: unknown;
  readonly gone?: unknown;
  readonly overflow?: unknown;
}

export const signal = (data: unknown): Signal => (data !== null && typeof data === "object" ? (data as Signal) : {});

/** A watch whose every signal is the whole state: the snapshot first, then the snapshot again on each change. */
export async function watchState<T>(
  host: Host,
  method: string,
  params: Record<string, unknown>,
  options: CallOptions | undefined,
  map: (snapshot: unknown) => T,
  handler: (state: T) => void,
): Promise<Registration> {
  const { sub } = await host.call<{ sub: number }>(method, params, options);
  return host.subscribe(sub, (data) => {
    const s = signal(data);
    if (s.snapshot === undefined) return;
    try {
      handler(map(s.snapshot));
    } catch (e) {
      logError(e);
    }
  });
}

/** Routes the `plugin.call`s of one kind to handlers by a key of the payload (an action's name, a service's, …). */
export class Router {
  readonly host: Host;
  #kinds = new Map<
    string,
    Map<string, (payload: Record<string, unknown>, from: From | undefined, signal: AbortSignal) => unknown>
  >();
  #bound: Disposable[] = [];

  constructor(host: Host) {
    this.host = host;
  }

  /** The handler for `kind` calls whose `payload[field]` is `key`; a second one for the same key is refused. */
  on(
    kind: string,
    field: string,
    key: string,
    fn: (payload: Record<string, unknown>, from: From | undefined, signal: AbortSignal) => unknown,
  ): Registration {
    let table = this.#kinds.get(kind);
    if (table === undefined) {
      table = new Map();
      this.#kinds.set(kind, table);
      const t = table;
      this.#bound.push(
        this.host.rpc.handle(kind, (payload, from, sig) => {
          const p = (payload ?? {}) as Record<string, unknown>;
          const handler = t.get(String(p[field]));
          if (handler === undefined) {
            throw new AgentloftError("unavailable", `no handler for ${kind} "${String(p[field])}"`, {
              reason: "noHandler",
            });
          }
          return handler(p, branded(from), sig);
        }),
      );
    }
    if (table.has(key)) throw bad(`a handler for ${kind} "${key}" is already registered: dispose it first`);
    table.set(key, fn);
    const t = table;
    return this.host.register(() => t.delete(key));
  }

  /** One handler for a whole kind (view lifecycle calls, which every view shares). */
  all(
    kind: string,
    fn: (payload: Record<string, unknown>, from: From | undefined, signal: AbortSignal) => unknown,
  ): void {
    this.#bound.push(
      this.host.rpc.handle(
        kind,
        (payload, from, sig) => fn((payload ?? {}) as Record<string, unknown>, branded(from), sig),
      ),
    );
  }

  release(): void {
    for (const d of this.#bound.splice(0)) d[Symbol.dispose]();
    this.#kinds.clear();
  }
}

/** A promise that settles once, from a signal or at stop; never rejects. */
export function outcome<T>(host: Host, sub: number, pick: (s: Signal) => T | undefined, atStop: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let reg: Registration | undefined = undefined;
    let done = false;
    const settle = (v: T) => {
      if (done) return;
      done = true;
      resolve(v);
      queueMicrotask(() => reg?.dispose());
    };
    const stop = host.register(() => settle(atStop));
    reg = host.subscribe(sub, (data) => {
      const v = pick(signal(data));
      if (v !== undefined) {
        settle(v);
        stop.dispose();
      }
    });
    if (done) queueMicrotask(() => reg?.dispose());
  });
}

export type { Json };
