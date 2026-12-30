// The host's calls to the daemon and the daemon's calls to the host, over the link (ADR 0024). This is what the
// `ctx` namespaces (deno-host/src/ctx/) are built on:
//
//   call(method, params, { signal?, timeoutMs? })  a request; `for` is added from the running handler's cause,
//                                                  while that handler runs; cancelled here once its signal aborted,
//                                                  and from work left behind by a call a guest caused (ADR 0024)
//   handle(kind, cb)                               the handler of a `plugin.call` kind
//   onSignal(sub, cb)                              a watch's or a handle's events (`signal { sub, data }`)
//   current()                                      the running handler's From, or null (also in work left behind)
//   streams.read(id), streams.write()              bytes above the message cap
//
// Kinds the daemon does not wait on (no reply is sent): view.disconnect, view.shown, view.hidden, abort, signal.
// Every other kind is answered with `host.reply` when its handler returns or throws; `abort { call }` aborts that
// handler's signal. Calls arrive only after `activate` has resolved: until then they wait here (an aborted one is
// dropped, one past its deadline skipped).

import { type Cause, currentCause, type From, guestCaused, runFor, runOwn } from "./context.ts";
import type { Link } from "./link.ts";
import { AgentloftError as SdkError } from "../../sdk/src/plugin/errors.ts";

export type { From } from "./context.ts";

/** The error codes of API 1.0 (closed per major). */
export type ErrorCode = "refused" | "badParams" | "limited" | "failed" | "timeout" | "cancelled" | "unavailable";

/** Every ctx call rejects with this. */
export class AgentloftError extends Error {
  readonly code: ErrorCode | string;
  readonly reason?: string;
  readonly retryMs?: number;

  constructor(code: ErrorCode | string, message: string, opts: { reason?: string; retryMs?: number } = {}) {
    super(message);
    this.name = "AgentloftError";
    this.code = code;
    if (opts.reason !== undefined) this.reason = opts.reason;
    if (opts.retryMs !== undefined) this.retryMs = opts.retryMs;
  }
}

export type CallOptions = { signal?: AbortSignal; timeoutMs?: number };

/** A handler of one `plugin.call` kind: gets the payload, who asked, and a signal aborted on `abort` or the deadline. */
export type Handler = (payload: unknown, from: From | undefined, signal: AbortSignal) => unknown;

/** Released by `dispose()` (and `using`). */
export type Disposable = { dispose(): void; [Symbol.dispose](): void };

/** The `plugin.call` kinds the daemon does not wait on. */
export const UNANSWERED = new Set(["view.disconnect", "view.shown", "view.hidden", "abort", "signal"]);

/** The default and the longest wait of a call (the daemon's own limits decide; these only shape the request). */
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 60_000;
/** The methods whose longest wait is another (the daemon's own limits match): `oauth.authorize` waits for a person. */
const MAX_TIMEOUT_OF: Record<string, number> = {
  "host.oauth.authorize": 5 * 60_000,
  "host.files.trash": 5 * 60_000,
  "host.net.server": 2 * 60_000,
};
/** Calls that only give back what the plugin itself holds (a hold, a watch, a program, a view, a terminal). Under a
 * live call they carry its cause like any other; once that call was aborted or ended they go out as the plugin's own,
 * not refused, so clean-up never leaks (ADR 0024). */
const RELEASES = new Set([
  "host.release",
  "host.unwatch",
  "host.processes.kill",
  "host.views.close",
  "host.terminals.close",
]);
/** What a guest's ended call may still release as the plugin's own: what the plugin holds, never a page or a
 * terminal, which a guest's call is refused (ADR 0031). */
const GUEST_RELEASES = new Set(["host.release", "host.unwatch", "host.processes.kill"]);

/** Signals that arrive before their listener are kept this long, for at most this many subs and this many per sub. */
export const HELD_MS = 10_000;
export const HELD_SUBS = 256;
export const HELD_PER_SUB = 64;

function deliver(cb: (data: unknown) => void, data: unknown): void {
  try {
    cb(data);
  } catch (e) {
    console.error("a signal handler threw:", e);
  }
}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

/** `plugin.call`'s data. `from` is absent for the daemon's own calls (a timer, a stop); `deadline` (milliseconds left) for the
 * kinds nobody waits on. */
type PluginCall = { plugin: string; call: number; kind: string; from?: From; deadline?: number; payload: unknown };

/** The codes a reply's error may carry (closed per major); any other becomes `failed` with the code as its reason. */
const REPLY_CODES = new Set(["refused", "badParams", "limited", "failed", "timeout", "cancelled", "unavailable"]);

/** A thrown value as a reply's error. */
export function replyError(error: unknown): { code: string; message: string; reason?: string; retryMs?: number } {
  // What `ctx` and plugins throw is the SDK's class, not this file's: both are known, the SDK's by its mark (which
  // holds across copies of its module).
  if (!(error instanceof AgentloftError) && !SdkError.is(error)) {
    return { code: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  const known = REPLY_CODES.has(error.code);
  const reason = known ? error.reason : error.code;
  return {
    code: known ? error.code : "failed",
    message: error.message,
    ...(reason ? { reason } : {}),
    ...(error.retryMs !== undefined && error.code === "limited" ? { retryMs: error.retryMs } : {}),
  };
}

function disposable(fn: () => void): Disposable {
  let done = false;
  const dispose = () => {
    if (!done) {
      done = true;
      fn();
    }
  };
  return { dispose, [Symbol.dispose]: dispose };
}

export class Rpc {
  #link: Link;
  #next = 1;
  #pending = new Map<number, Pending>();
  #handlers = new Map<string, Handler>();
  #signals = new Map<number, Set<(data: unknown) => void>>();
  /** The handlers running, by call id, so `abort` reaches them. */
  #running = new Map<number, AbortController>();
  /** Signals for a sub nobody listens to yet (a watch's answer and its first signal race), kept HELD_MS. */
  #heldSignals = new Map<number, { at: number; data: unknown[] }>();
  #now: () => number;
  /** Calls that came before `open()`, with when each came. */
  #held: { c: PluginCall; at: number }[] | null = [];
  #ended = false;

  constructor(link: Link, now: () => number = Date.now) {
    this.#link = link;
    this.#now = now;
  }

  /** Feeds a JSON frame from the daemon. */
  receive(text: string): void {
    let msg: {
      type: string;
      id?: number;
      result?: unknown;
      error?: { code: string; message: string; reason?: string; retryMs?: number };
      topic?: string;
      data?: unknown;
    };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === "response" && typeof msg.id === "number") {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      p?.resolve(msg.result);
    } else if (msg.type === "error") {
      const e = msg.error ?? { code: "failed", message: "no error given" };
      const err = new AgentloftError(e.code, e.message, { reason: e.reason, retryMs: e.retryMs });
      if (typeof msg.id === "number") {
        const p = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        p?.reject(err);
      }
    } else if (msg.type === "event" && msg.topic === "plugin.call") {
      this.#arrived(msg.data as PluginCall);
    }
  }

  /** Lets held calls through: `activate` has resolved. */
  open(): void {
    const held = this.#held ?? [];
    this.#held = null;
    const now = this.#now();
    for (const { c, at } of held) {
      // One whose deadline passed meanwhile is over at the daemon: it is not run late.
      const left = (c.deadline ?? 0) > 0 ? c.deadline! - (now - at) : 0;
      if ((c.deadline ?? 0) > 0 && left <= 0) continue;
      this.#dispatch(left > 0 ? { ...c, deadline: left } : c);
    }
  }

  /** The link ended: every pending call rejects, every handler is aborted. */
  end(): void {
    this.#ended = true;
    const err = new AgentloftError("unavailable", "the link to the daemon ended");
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
    for (const c of this.#running.values()) c.abort(err);
  }

  /** A request to the daemon, for the running handler's cause if there is one. */
  call<R = unknown>(method: string, params: unknown = {}, opts: CallOptions = {}): Promise<R> {
    if (this.#ended) return Promise.reject(new AgentloftError("unavailable", "the link to the daemon ended"));
    const max = MAX_TIMEOUT_OF[method] ?? MAX_TIMEOUT_MS;
    if (opts.timeoutMs !== undefined && !(opts.timeoutMs > 0 && opts.timeoutMs <= max)) {
      return Promise.reject(new AgentloftError("badParams", `timeoutMs must be 1 to ${max}`));
    }
    if (opts.signal?.aborted) return Promise.reject(new AgentloftError("cancelled", "aborted before it was sent"));
    const cause = currentCause();
    const leftBehind = cause !== null && !this.#running.has(cause.call);
    // A release after its call was aborted or ended goes out as the plugin's own (a guest's: only what the plugin
    // holds).
    const ended = cause !== null && (cause.signal.aborted || leftBehind);
    const own = ended && RELEASES.has(method) && (!guestCaused(cause.from) || GUEST_RELEASES.has(method));
    // A handler whose call was aborted (by its caller or its deadline) does no more for it, nor does its work left
    // behind (ADR 0024).
    if (!own && cause?.signal.aborted) {
      return Promise.reject(new AgentloftError("cancelled", "the call this work was for was aborted"));
    }
    // Work left behind by a call a guest caused does nothing more: the plugin's own grants are never a guest's.
    if (!own && leftBehind && guestCaused(cause.from)) {
      return Promise.reject(new AgentloftError("cancelled", "the guest's call has ended", { reason: "callEnded" }));
    }
    const id = this.#next;
    this.#next = this.#next >= 0x7fffffff ? 1 : this.#next + 1;
    const request: Record<string, unknown> = { type: "request", id, method, params };
    // Work a handler started may outlive it (a timer, a promise, a listener): once the call is answered it is no
    // longer pending at the daemon, which would refuse a `for` naming it, so that work acts as the plugin itself.
    if (cause && !leftBehind && !own) request.for = cause.call;
    if (opts.timeoutMs !== undefined) request.timeoutMs = opts.timeoutMs;
    return new Promise<R>((resolve, reject) => {
      const onAbort = () => {
        if (this.#pending.delete(id)) {
          this.#link.send(
            JSON.stringify({ type: "request", id: this.#nextId(), method: "host.cancel", params: { request: id } }),
          );
          reject(new AgentloftError("cancelled", "the call was aborted"));
        }
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (v) => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve(v as R);
        },
        reject: (e) => {
          opts.signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
      });
      try {
        this.#link.send(JSON.stringify(request));
      } catch (e) {
        this.#pending.delete(id);
        reject(new AgentloftError("limited", e instanceof Error ? e.message : String(e)));
      }
    });
  }

  #nextId(): number {
    const id = this.#next;
    this.#next = this.#next >= 0x7fffffff ? 1 : this.#next + 1;
    return id;
  }

  /** The handler of `kind`; a second one replaces the first. */
  handle(kind: string, cb: Handler): Disposable {
    this.#handlers.set(kind, cb);
    return disposable(() => {
      if (this.#handlers.get(kind) === cb) this.#handlers.delete(kind);
    });
  }

  /** Called with each `signal { sub, data }` for `sub`, first with those that came before it, in order. A listener runs
   * for the cause it was registered under: once that call has been answered, its ctx calls are work left behind
   * (refused for a guest's call, the plugin's own for any other; ADR 0024). */
  onSignal(sub: number, listener: (data: unknown) => void): Disposable {
    const cause = currentCause();
    const cb = cause ? (data: unknown) => runFor(cause, () => listener(data)) : listener;
    let set = this.#signals.get(sub);
    if (!set) this.#signals.set(sub, set = new Set());
    set.add(cb);
    const held = this.#heldSignals.get(sub);
    this.#heldSignals.delete(sub);
    if (held && this.#now() - held.at <= HELD_MS) { for (const data of held.data) deliver(cb, data); }
    return disposable(() => {
      set.delete(cb);
      if (!set.size) this.#signals.delete(sub);
    });
  }

  /** The running handler's From; null for the plugin's own work, work a handler left behind included. */
  current(): From | null {
    const cause = currentCause();
    return cause && this.#running.has(cause.call) ? cause.from ?? null : null;
  }

  #arrived(c: PluginCall): void {
    // Signals and aborts are never held: they belong to work already under way.
    if (c.kind === "signal") {
      const { sub, data } = (c.payload ?? {}) as { sub: number; data: unknown };
      const listeners = this.#signals.get(sub);
      if (listeners) { for (const cb of listeners) deliver(cb, data); }
      else this.#hold(sub, data);
      return;
    }
    if (c.kind === "abort") {
      const { call } = (c.payload ?? {}) as { call: number };
      this.#running.get(call)?.abort(new AgentloftError("cancelled", "the caller cancelled"));
      // One still held is dropped: it never runs.
      if (this.#held) this.#held = this.#held.filter((h) => h.c.call !== call);
      return;
    }
    if (this.#held) this.#held.push({ c, at: this.#now() });
    else this.#dispatch(c);
  }

  #hold(sub: number, data: unknown): void {
    const now = this.#now();
    for (const [s, h] of this.#heldSignals) if (now - h.at > HELD_MS) this.#heldSignals.delete(s);
    let held = this.#heldSignals.get(sub);
    if (!held) {
      if (this.#heldSignals.size >= HELD_SUBS) {
        const oldest = this.#heldSignals.keys().next().value!;
        this.#heldSignals.delete(oldest);
      }
      this.#heldSignals.set(sub, held = { at: now, data: [] });
    }
    if (held.data.length < HELD_PER_SUB) held.data.push(data);
  }

  #dispatch(c: PluginCall): void {
    const answered = !UNANSWERED.has(c.kind);
    const handler = this.#handlers.get(c.kind);
    if (!handler) {
      if (answered) this.#reply(c.call, undefined, new AgentloftError("unavailable", `no handler for ${c.kind}`));
      return;
    }
    const controller = new AbortController();
    const deadline = c.deadline ?? 0;
    const timer = deadline > 0
      ? setTimeout(() => controller.abort(new AgentloftError("timeout", "the call's deadline passed")), deadline)
      : undefined;
    this.#running.set(c.call, controller);
    // Only a call the daemon waits on is pending there, so only its handler's calls may name it as their cause.
    const cause: Cause = { call: c.call, from: c.from, signal: controller.signal };
    const run = (fn: () => Promise<void>) => answered ? runFor(cause, fn) : runOwn(fn);
    run(async () => {
      try {
        const result = await handler(c.payload, c.from, controller.signal);
        if (answered) this.#reply(c.call, result ?? {}, undefined);
      } catch (e) {
        if (answered) this.#reply(c.call, undefined, e);
        else console.error(`the ${c.kind} handler threw:`, e);
      } finally {
        clearTimeout(timer);
        this.#running.delete(c.call);
      }
    });
  }

  #reply(call: number, result: unknown, error: unknown): void {
    const params: Record<string, unknown> = { call };
    if (error === undefined) params.result = result;
    else {
      params.error = replyError(error);
    }
    // The reply is the plugin's own work, never for the call it answers.
    this.#link.send(JSON.stringify({ type: "request", id: this.#nextId(), method: "host.reply", params }));
  }

  /** Bytes above the message cap: a stream the daemon named, or a new one to the daemon. */
  readonly streams = {
    read: (id: number): ReadableStream<Uint8Array> => this.#link.streams.read(id),
    write: (): { id: number; stream: WritableStream<Uint8Array> } => this.#link.streams.write(),
  };
}
