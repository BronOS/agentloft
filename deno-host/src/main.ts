// What Deno runs for a plugin host (ADR 0024): `deno run <flags> main.ts <the plugin's main as a file URL>`.
//
// 1. Console output goes to stderr: stdout is the link.
// 2. `host.ready` tells the daemon the library is up and answers who this host is.
// 3. The plugin's main is imported; its default export is its definition (`definePlugin`).
// 4. `activate(ctx)` runs (10 s); a throw or a hang ends the host, which the daemon counts as a crash.
// 5. Calls the daemon made meanwhile are let through.
// The host ends when the daemon closes its stdin, or on a broken frame.

import { Link, LinkError } from "./link.ts";
import { activate, consoleToStderr, install, type PluginDefinition } from "./lifecycle.ts";
import { Rpc } from "./rpc.ts";

/** The host library's API version, told in `host.ready`. */
export const SDK_VERSION = "1.0.0-dev";

/** What `host.ready` answers. */
export type HostInfo = {
  plugin: { id: string; version: string; dataDir: string };
  /** A project-scoped host's project. */
  project?: { id: string; name: string; folder: string };
  /** The manifest's command names. */
  commands?: string[];
};

/** The plugin's `ctx`, and what releases its watches and handles once `deactivate` has run. */
export type Context = { ctx: unknown; release(): void | Promise<void> };

export type CreateContext = (rpc: Rpc, info: HostInfo) => Context | Promise<Context>;

export type StartOptions = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** The plugin's main module, as a URL. */
  main: string;
  createContext: CreateContext;
  /** How the host ends: `Deno.exit` in a real host. */
  exit: (code: number) => void;
};

/** Runs a host to its end: calls `exit` with 0 when the daemon closed the link, 1 when it broke or the plugin did
 * not start. */
export async function start(opts: StartOptions): Promise<void> {
  const link = new Link(opts.readable, opts.writable);
  const rpc = new Rpc(link);
  const ended = link.run((text) => rpc.receive(text)).then(
    () => 0,
    (e) => {
      console.error(e instanceof LinkError ? `the link broke: ${e.message}` : e);
      return 1;
    },
  ).then((code) => {
    rpc.end();
    link.writer.close();
    return code;
  });

  const up = (async () => {
    const info = await rpc.call<HostInfo>("host.ready", { sdk: SDK_VERSION });
    const mod = await import(opts.main);
    const def = mod.default as PluginDefinition | undefined;
    if (!def || typeof def.activate !== "function") {
      throw new Error("the plugin's main has no default export from definePlugin (no activate)");
    }
    const { ctx, release } = await opts.createContext(rpc, info);
    install(rpc, def, release);
    await activate(def, ctx);
    rpc.open();
  })();

  let over = false;
  ended.then(() => (over = true));
  const code = await Promise.race([
    ended,
    up.then(
      () => ended,
      (e) => {
        // After the link ended, the failure is only that: nothing more to say.
        if (!over) console.error("the plugin did not start:", e);
        link.writer.close();
        return 1;
      },
    ),
  ]);
  await link.writer.done;
  opts.exit(code);
}

/** The ctx factory of the host library (deno-host/src/ctx/index.ts). */
async function realContext(): Promise<CreateContext> {
  const mod = await import(new URL("./ctx/index.ts", import.meta.url).href);
  return mod.createContext as CreateContext;
}

if (import.meta.main) {
  consoleToStderr();
  // A plugin's stray promise is logged, not the end of its host.
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    console.error("an unhandled rejection:", e.reason);
  });
  const main = Deno.args[0];
  if (!main) {
    console.error("main.ts needs the plugin's main as its argument");
    Deno.exit(2);
  }
  // The host library itself failing to load is the end of the host, with a failing code: the rejection handler
  // above would otherwise swallow it and the host would exit 0 with nothing done.
  let createContext: CreateContext;
  try {
    createContext = await realContext();
  } catch (e) {
    console.error("the host library did not load:", e);
    Deno.exit(1);
  }
  await start({
    readable: Deno.stdin.readable,
    writable: Deno.stdout.writable,
    main,
    createContext,
    exit: (code) => Deno.exit(code),
  }).catch((e) => {
    console.error("the host failed:", e);
    Deno.exit(1);
  });
}
