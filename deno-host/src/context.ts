// Who a handler runs for (ADR 0024, "causes"): each `plugin.call` handler runs inside an async context holding the
// call's id, its `From` and its abort signal, and every ctx call made from it, at any depth (awaits, timers,
// microtasks: checked on Deno 2.9.9), carries `for: <call>` while the handler runs. The daemon then applies the
// narrower rights of that cause. Work the handler leaves behind acts as the plugin itself, except for a call a guest
// caused: there it is refused here (ADR 0024). This is cooperative: it keeps a correct plugin from acting for a guest
// beyond the guest's rights; a plugin that drops it acts as itself.

import { AsyncLocalStorage } from "node:async_hooks";

/** Who asked, as the daemon attested it. */
export type From = {
  principal:
    | { kind: "owner" }
    | { kind: "guest"; access: "read" | "write" }
    | { kind: "agent"; terminal: number }
    | { kind: "localShell" }
    | { kind: "plugin"; plugin: string };
  client?: number;
  project?: string;
  chain?: string[];
  /** Set when a guest's act started the chain this call is part of (another plugin's service call for a guest). */
  guest?: "read" | "write";
  /** The terminal of the agent whose command started that chain. */
  agent?: number;
};

/** Whether a guest's act caused the call: a guest asked, or the chain it is part of started with one. */
export function guestCaused(from: From | undefined): boolean {
  return from?.principal.kind === "guest" || from?.guest !== undefined;
}

/** The call a handler runs for. */
export type Cause = { call: number; from?: From; signal: AbortSignal };

const storage = new AsyncLocalStorage<Cause>();

/** Runs `fn` for `cause`: everything it starts, now or later, sees that cause. */
export function runFor<T>(cause: Cause, fn: () => T): T {
  return storage.run(cause, fn);
}

/** The cause of the code running now; null for the plugin's own work (activate, its own timers' setup). */
export function currentCause(): Cause | null {
  return storage.getStore() ?? null;
}

/** Runs `fn` as the plugin's own work, with no cause, even inside a handler. */
export function runOwn<T>(fn: () => T): T {
  return storage.exit(fn);
}
