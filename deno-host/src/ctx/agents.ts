// ctx.agents: the coding agents the daemon runs, and the outcome of every text this plugin sent. Each method is one
// host call (the daemon checks the right and the reach). One "sendOutcome" call kind carries every outcome; it goes to
// the live SendHandle, else to the view whose "Send to agent" sent it, else to this namespace's handler.

import type { CallOptions, Registration } from "../../../sdk/src/plugin/base.ts";
import type {
  AgentInfo,
  AgentKind,
  AgentOpenOptions,
  Agents,
  AgentStatus,
  LatestReply,
  ProjectOptions,
  SendHandle,
  SendOutcome,
} from "../../../sdk/src/plugin/ctx.ts";
import type { TerminalEnded, TerminalHandle } from "../../../sdk/src/plugin/handles.ts";
import type { TerminalId } from "../../../sdk/src/plugin/from.ts";
import { bad, type Host, logError, outcome, type Router, watchState } from "./host.ts";

const STATUSES: ReadonlySet<string> = new Set(["starting", "busy", "waiting", "needsYou", "exited", "unknown"]);

/** A status this version does not know reads as unknown. */
export function knownStatus(status: unknown): AgentStatus {
  return typeof status === "string" && STATUSES.has(status) ? (status as AgentStatus) : "unknown";
}

const listed = (a: AgentInfo): AgentInfo => ({ ...a, status: knownStatus(a.status) });
const agentList = (s: unknown) =>
  (Array.isArray(s) ? (s as AgentInfo[]) : ((s as { agents?: AgentInfo[] } | null)?.agents ?? [])).map(listed);

/** Where outcomes go when no handle waits: each view's handler (set by ctx.views), then the plugin's own. */
export interface OutcomeRoutes {
  readonly byView: Map<string, (outcome: SendOutcome) => void>;
}

export function outcomeRoutes(): OutcomeRoutes {
  return { byView: new Map() };
}

function tell(handler: (outcome: SendOutcome) => void, o: SendOutcome): void {
  try {
    const r: unknown = handler(o);
    if (r instanceof Promise) r.catch(logError);
  } catch (e) {
    logError(e);
  }
}

/** The outcome as the plugin sees it: only the fields that are there. */
function outcomeOf(p: Record<string, unknown>): SendOutcome {
  const o: Record<string, unknown> = { id: String(p.id ?? ""), terminal: p.terminal, outcome: p.outcome };
  for (const k of ["reason", "placement", "view"]) if (p[k] !== undefined && p[k] !== null) o[k] = p[k];
  return o as unknown as SendOutcome;
}

/** The handle of an agent's tab the daemon just opened. */
export function opened(host: Host, r: { terminal: TerminalId; sub: number }): TerminalHandle {
  const ended = outcome<TerminalEnded>(
    host,
    r.sub,
    (s) =>
      s.ended !== undefined
        ? { code: (s.ended as TerminalEnded).code ?? null }
        : s.closed !== undefined
        ? { code: null }
        : undefined,
    { code: null },
  );
  return { terminal: r.terminal, ended };
}

export function agents(host: Host, router: Router, routes: OutcomeRoutes): Agents {
  /** The sends whose handle still waits for its outcome, by send id. */
  const waiting = new Map<string, (o: SendOutcome) => void>();
  /** Sends asked for and not yet answered: an outcome may come before the send id does. */
  const asked = new Set<Promise<unknown>>();
  let onOutcome: ((outcome: SendOutcome) => void) | undefined;

  router.all("sendOutcome", async (p) => {
    const o = outcomeOf(p);
    // A refusal can come back before the send's own answer names its id: wait for the sends still being asked.
    if (!waiting.has(o.id) && asked.size > 0) await Promise.allSettled([...asked]);
    const settle = waiting.get(o.id);
    if (settle !== undefined) {
      waiting.delete(o.id);
      settle(o);
      return {};
    }
    const byView = o.view === undefined ? undefined : routes.byView.get(o.view);
    const handler = byView ?? onOutcome;
    if (handler !== undefined) tell(handler, o);
    return {};
  });

  return {
    async kinds(options?: CallOptions): Promise<AgentKind[]> {
      const r = await host.call<{ agents: AgentKind[] }>("host.agents.kinds", {}, options);
      return r.agents ?? [];
    },
    async list(options?: ProjectOptions): Promise<AgentInfo[]> {
      const r = await host.call<{ agents: AgentInfo[] }>("host.agents.list", {
        project: host.project(options?.project),
      }, options);
      return agentList(r.agents);
    },
    watch(handler: (agents: readonly AgentInfo[]) => void, options?: ProjectOptions): Promise<Registration> {
      return watchState(
        host,
        "host.agents.watch",
        { project: host.project(options?.project) },
        options,
        agentList,
        handler,
      );
    },
    async open(options: AgentOpenOptions): Promise<TerminalHandle> {
      if (typeof options?.agent !== "string" || options.agent === "") throw bad("open needs an agent's id: { agent }");
      const r = await host.call<{ terminal: TerminalId; sub: number }>("host.agents.open", {
        project: host.project(options.project),
        agent: options.agent,
        model: options.model,
        effort: options.effort,
        place: options.place,
        name: options.name,
        cwd: options.cwd,
        mode: options.mode,
      }, options);
      return opened(host, r);
    },
    async send(terminal: TerminalId, text: string, options?: CallOptions): Promise<SendHandle> {
      if (typeof text !== "string") throw bad("send takes the text as a string");
      if (typeof terminal !== "number") throw bad("send needs the agent's terminal");
      if (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) {
        throw bad("send's options are an object");
      }
      if (options !== undefined && options !== null && "typed" in options) {
        throw bad("a backend's send types no line: only a view's Send to agent, which the person sees, carries one");
      }
      const call = host.call<{ send: string }>("host.agents.send", { terminal, text }, options);
      asked.add(call);
      let id: string;
      try {
        id = String((await call).send);
      } finally {
        asked.delete(call);
      }
      const settled = new Promise<SendOutcome>((resolve) => waiting.set(id, resolve));
      return {
        id,
        outcome: settled,
        async cancel(options?: CallOptions): Promise<void> {
          await host.call("host.agents.cancel", { send: id }, options);
        },
      };
    },
    async latestReply(terminal: TerminalId, options?: CallOptions): Promise<LatestReply | null> {
      const r = await host.call<{ reply?: LatestReply | null }>("host.agents.latestReply", { terminal }, options);
      return r.reply ?? null;
    },
    onSendOutcome(handler: (outcome: SendOutcome) => void): Registration {
      if (onOutcome !== undefined) throw bad("agents.onSendOutcome has a handler already: dispose it first");
      onOutcome = handler;
      return host.register(() => {
        if (onOutcome === handler) onOutcome = undefined;
      });
    },
  };
}
