// A host's life as the plugin sees it (ADR 0024, "Lifecycle"): its definition's activate, deactivate, check and setup,
// explicit holds, and the plugin's log.

import { AgentloftError, type Disposable, type From, type Rpc } from "./rpc.ts";

/** What a plugin's `main` default-exports (`definePlugin` returns it). */
export type PluginDefinition = {
  activate(ctx: unknown): unknown;
  deactivate?(reason: string, signal: AbortSignal): unknown;
  check?(from: From | undefined): { ok: boolean; message?: string } | Promise<{ ok: boolean; message?: string }>;
  setup?(step: string, from: From | undefined): unknown;
};

/** How long `activate` and `check` may take, and `deactivate` within the stop call's grace. */
export const ACTIVATE_MS = 10_000;
export const CHECK_MS = 10_000;
export const DEACTIVATE_MS = 5_000;

/** Marks a stderr line as the plugin's own log entry (`ctx.log`), told apart from what else reaches stderr: the
 * record separator, which the daemon strips, recording the source as `log`. */
export const LOG_MARK = String.fromCharCode(0x1e);

export type LogLevel = "debug" | "info" | "warn" | "error";

const encoder = new TextEncoder();

function writeErr(text: string): void {
  try {
    Deno.stderr.writeSync(encoder.encode(text));
  } catch {
    // Nowhere to say it.
  }
}

/** One entry of the plugin's log: a line on stderr, marked, holding the level and the text as JSON. */
export function log(level: LogLevel, ...args: unknown[]): void {
  const text = args.map((a) => (typeof a === "string" ? a : Deno.inspect(a))).join(" ");
  writeErr(`${LOG_MARK}${JSON.stringify({ level, text })}\n`);
}

/** Stdout is the link: everything `console` prints goes to stderr instead, unmarked (the daemon logs it as stderr). */
export function consoleToStderr(): void {
  const print = (...args: unknown[]) =>
    writeErr(args.map((a) => (typeof a === "string" ? a : Deno.inspect(a))).join(" ") + "\n");
  for (const name of ["log", "info", "debug", "warn", "error", "trace", "dir", "table"] as const) {
    (console as unknown as Record<string, unknown>)[name] = print;
  }
}

/** Keeps the host running while held (shown on the plugin's page and in `aloft plugin status`). */
export async function hold(rpc: Rpc, reason: string): Promise<Disposable> {
  const { hold } = await rpc.call<{ hold: number }>("host.hold", { reason });
  let done = false;
  const dispose = () => {
    if (done) return;
    done = true;
    rpc.call("host.release", { hold }).catch(() => {});
  };
  return { dispose, [Symbol.dispose]: dispose };
}

function within<T>(ms: number, what: string, work: Promise<T>, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const e = new AgentloftError("timeout", `${what} took longer than ${ms} ms`);
      controller?.abort(e);
      reject(e);
    }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Runs `activate`; a throw or a hang past ACTIVATE_MS is the host's failure to start. */
export function activate(def: PluginDefinition, ctx: unknown): Promise<unknown> {
  return within(ACTIVATE_MS, "activate", Promise.resolve().then(() => def.activate(ctx)));
}

/** The handlers core calls on every plugin: stop (deactivate, then `release` the ctx's watches), check, setup. */
export function install(rpc: Rpc, def: PluginDefinition, release: () => void | Promise<void>): void {
  rpc.handle("stop", async (payload) => {
    const { reason } = (payload ?? {}) as { reason?: string };
    const deactivate = def.deactivate;
    try {
      if (deactivate) {
        const controller = new AbortController();
        const work = Promise.resolve().then(() => deactivate.call(def, reason ?? "stop", controller.signal));
        await within(DEACTIVATE_MS, "deactivate", work, controller);
      }
    } finally {
      await release();
    }
    return {};
  });
  rpc.handle("check", async (_payload, from) => {
    const check = def.check;
    if (!check) return { ok: true };
    const r = await within(CHECK_MS, "check", Promise.resolve().then(() => check.call(def, from)));
    return { ok: !!r?.ok, ...(r?.message ? { message: String(r.message) } : {}) };
  });
  rpc.handle("setup", async (payload, from) => {
    const { step } = (payload ?? {}) as { step?: string };
    const setup = def.setup;
    if (!setup) throw new AgentloftError("unavailable", "this plugin has no setup steps");
    return (await setup.call(def, String(step), from)) ?? {};
  });
}
