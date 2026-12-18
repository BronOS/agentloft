import type { CallOptions, Json, Registration, ViewHost } from "../../../sdk/src/plugin/base.ts";
import type {
  SendOutcome,
  SendTextRequest,
  ViewListOptions,
  ViewOpenOptions,
  Views,
} from "../../../sdk/src/plugin/ctx.ts";
import type { From, InstanceId, PlacementId, ProjectId } from "../../../sdk/src/plugin/from.ts";
import type { CloseHow, RevealOptions, ViewClosed, ViewHandle, ViewInstance } from "../../../sdk/src/plugin/handles.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import { bad, checkMessage, type Host, logError, needFrom, outcome, type Router, toError } from "./host.ts";

const HOSTS: readonly string[] = ["tab", "zone", "slot", "overlay", "settings"];

type Placed = { placement: PlacementId; view: string; host: ViewHost; project?: ProjectId; key?: string; sub?: number };

type Live = { instance: InstanceId; placement: PlacementId; view: string; host: ViewHost; from: From; shown: boolean };

type MessageHandler = (message: Json, instance: ViewInstance) => Json | void | Promise<Json | void>;

export function views(host: Host, router: Router): Views {
  const live = new Map<InstanceId, Live>();
  const placementView = new Map<PlacementId, string>();
  const watchers = new Map<string, Set<(instances: readonly ViewInstance[]) => void>>();
  const onMessage = new Map<string, MessageHandler>();
  const onSendText = new Map<string, (request: SendTextRequest) => string | Promise<string>>();

  function instanceOf(l: Live): ViewInstance {
    return {
      instance: l.instance,
      placement: l.placement,
      view: l.view,
      host: l.host,
      from: l.from,
      get shown() {
        return live.get(l.instance)?.shown ?? false;
      },
      async post(message: Json, options?: CallOptions): Promise<void> {
        checkMessage(message);
        await host.call("host.views.post", { placement: l.placement, instance: l.instance, data: message }, options);
      },
    };
  }

  const instancesOf = (view: string) => [...live.values()].filter((l) => l.view === view).map(instanceOf);

  function changed(view: string): void {
    const set = watchers.get(view);
    if (set === undefined) return;
    const list = instancesOf(view);
    for (const fn of [...set]) {
      try {
        fn(list);
      } catch (e) {
        logError(e);
      }
    }
  }

  // A page connecting, leaving, shown or hidden: the daemon tells the backend, which keeps the list views.watch gives.
  router.all("view.connect", (p, from) => {
    const l: Live = {
      instance: p["instance"] as InstanceId,
      placement: p["placement"] as PlacementId,
      view: String(p["view"]),
      host: p["host"] as ViewHost,
      from: needFrom(from, "view.connect"),
      shown: p["shown"] !== false,
    };
    live.set(l.instance, l);
    placementView.set(l.placement, l.view);
    changed(l.view);
    return null;
  });
  router.all("view.disconnect", (p) => {
    const l = live.get(p["instance"] as InstanceId);
    if (l !== undefined) {
      live.delete(l.instance);
      changed(l.view);
    }
    return null;
  });
  for (const [kind, shown] of [["view.shown", true], ["view.hidden", false]] as const) {
    router.all(kind, (p) => {
      const l = live.get(p["instance"] as InstanceId);
      if (l !== undefined && l.shown !== shown) {
        l.shown = shown;
        changed(l.view);
      }
      return null;
    });
  }
  // A page's message. With `req` it is a request: the handler's answer (or its error) goes back to that page as a
  // post with `re`; the call itself is answered with null either way.
  router.all("view.message", async (p) => {
    const l = live.get(p["instance"] as InstanceId);
    if (l === undefined) throw new AgentloftError("unavailable", "that page is gone", { reason: "gone" });
    const req = typeof p["req"] === "number" ? p["req"] : undefined;
    const handler = onMessage.get(l.view);
    let answer: { data: Json } | { error: { code: string; message: string; reason?: string } };
    try {
      if (handler === undefined) {
        throw new AgentloftError("unavailable", `the view ${l.view} has no message handler`, { reason: "noHandler" });
      }
      const data = await handler((p["data"] ?? null) as Json, instanceOf(l));
      const out = data === undefined ? null : data;
      if (req !== undefined) checkMessage(out);
      answer = { data: out };
    } catch (e) {
      if (req === undefined) throw e;
      const err = toError(e);
      answer = {
        error: { code: err.code, message: err.message, ...(err.reason === undefined ? {} : { reason: err.reason }) },
      };
    }
    if (req !== undefined) {
      const body = "data" in answer ? { data: answer.data } : { data: null, error: answer.error };
      await host.call("host.views.post", { placement: l.placement, instance: l.instance, ...body, re: req });
    }
    return null;
  });
  router.all("sendText", async (p, from) => {
    const placement = p["placement"] as PlacementId;
    const view = placementView.get(placement);
    const handler = view === undefined ? undefined : onSendText.get(view);
    if (handler === undefined) {
      throw new AgentloftError("unavailable", "this view sends no text", { reason: "noHandler" });
    }
    const text = await handler({ id: String(p["id"] ?? ""), placement, from: needFrom(from, "sendText") });
    if (typeof text !== "string") throw bad("onSendText answers a string");
    return { text };
  });

  function handle(p: Placed): ViewHandle {
    placementView.set(p.placement, p.view);
    const closed: Promise<ViewClosed> = p.sub === undefined
      ? new Promise((resolve) => void host.register(() => resolve({ how: "stopped" })))
      : outcome<ViewClosed>(
        host,
        p.sub,
        (
          s,
        ) => (s.closed === undefined
          ? undefined
          : { how: ((s.closed as { how?: CloseHow }).how ?? "person") as CloseHow }),
        { how: "stopped" },
      );
    const set = (fields: Record<string, unknown>, options?: CallOptions) =>
      host.call<void>("host.views.set", { placement: p.placement, ...fields }, options).then(() => {});
    const h: ViewHandle = {
      placement: p.placement,
      view: p.view,
      host: p.host,
      project: p.project as ProjectId,
      closed,
      close: (options) => host.call<void>("host.views.close", { placement: p.placement }, options).then(() => {}),
      raise: (options) => host.call<void>("host.views.raise", { placement: p.placement }, options).then(() => {}),
      async reveal(options: RevealOptions) {
        if (options?.client === undefined) throw bad("reveal needs the window: { client }");
        await host.call("host.views.reveal", { placement: p.placement, client: options.client }, options);
      },
      setTitle: (title, options) => set({ title }, options),
      // Text on the wire; `""` clears.
      setBadge: (badge, options) => set({ badge: badge === null ? "" : String(badge) }, options),
      setMeta: (meta, options) => set({ meta: meta ?? "" }, options),
    };
    return p.key === undefined ? h : { ...h, key: p.key };
  }

  return {
    async open(options: ViewOpenOptions): Promise<ViewHandle> {
      if (typeof options?.view !== "string" || options.view === "") {
        throw bad("open names the view by its id in the manifest");
      }
      if (!HOSTS.includes(options.host)) throw bad(`host is one of ${HOSTS.join(", ")}`);
      if (options.params !== undefined) checkMessage(options.params);
      const project = host.project(options.project);
      const r = await host.call<{ placement: PlacementId; sub: number; project?: ProjectId }>(
        "host.views.open",
        {
          view: options.view,
          host: options.host,
          project,
          key: options.key,
          params: options.params,
          title: options.title,
          focus: options.focus,
          client: options.client ?? host.rpc.current()?.client,
          overlay: options.overlay,
          size: options.size,
        },
        options,
      );
      const placed: Placed = {
        placement: r.placement,
        view: options.view,
        host: options.host,
        project: (r.project ?? project) as ProjectId,
        sub: r.sub,
      };
      return handle(options.key === undefined ? placed : { ...placed, key: options.key });
    },
    async list(options?: ViewListOptions): Promise<ViewHandle[]> {
      const r = await host.call<{ placements: Placed[] }>("host.views.list", {
        view: options?.view,
        project: options?.project,
      }, options);
      return r.placements.map((p) => handle({ ...p, project: p.project ?? host.project(options?.project) }));
    },
    onMessage(view: string, handler: MessageHandler): Registration {
      if (onMessage.has(view)) throw bad(`the view ${view} has a message handler already: dispose it first`);
      onMessage.set(view, handler);
      return host.register(() => onMessage.delete(view));
    },
    // deno-lint-ignore require-await -- async so a throw (the plugin stopping) rejects, as every ctx call does
    async watch(view: string, handler: (instances: readonly ViewInstance[]) => void): Promise<Registration> {
      let set = watchers.get(view);
      if (set === undefined) {
        set = new Set();
        watchers.set(view, set);
      }
      const s = set;
      s.add(handler);
      const reg = host.register(() => s.delete(handler));
      try {
        handler(instancesOf(view));
      } catch (e) {
        logError(e);
      }
      return reg;
    },
    onSendText(view: string, handler: (request: SendTextRequest) => string | Promise<string>): Registration {
      if (onSendText.has(view)) throw bad(`the view ${view} has a send handler already: dispose it first`);
      onSendText.set(view, handler);
      return host.register(() => onSendText.delete(view));
    },
    onSendOutcome(_view: string, _handler: (outcome: SendOutcome) => void): Registration {
      // Agents come in a later version: nothing calls it yet.
      return host.register(() => {});
    },
  };
}
