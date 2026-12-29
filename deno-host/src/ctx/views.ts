import type { CallOptions, Json, Registration, ViewHost } from "../../../sdk/src/plugin/base.ts";
import type {
  ItemTextRequest,
  SendOutcome,
  SendTextAnswer,
  SendTextRequest,
  ViewListOptions,
  ViewOpenOptions,
  Views,
} from "../../../sdk/src/plugin/ctx.ts";
import type { From, InstanceId, PlacementId, ProjectId } from "../../../sdk/src/plugin/from.ts";
import type { CloseHow, RevealOptions, ViewClosed, ViewHandle, ViewInstance } from "../../../sdk/src/plugin/handles.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import type { PlacementInfo, ViewInstanceInfo } from "../../../sdk/src/plugin.gen.ts";
import { bad, branded, checkMessage, type Host, needFrom, outcome, type Router, toError, watchState } from "./host.ts";
import type { OutcomeRoutes } from "./agents.ts";

const HOSTS: readonly string[] = ["tab", "zone", "slot", "overlay", "settings"];

type Placed = { placement: PlacementId; view: string; host: ViewHost; project?: ProjectId; key?: string; sub?: number };

type Live = { instance: InstanceId; placement: PlacementId; view: string; from: From; shown: boolean };

type SendTextHandler = (request: SendTextRequest) => string | SendTextAnswer | Promise<string | SendTextAnswer>;

type ItemTextHandler = (request: ItemTextRequest) => string | Promise<string>;

/** The most of an item's text that goes to the daemon, in UTF-16 units: more than it sends on, so it sees what is cut. */
const ITEM_UNITS = 64 * 1024;

type MessageHandler = (message: Json, instance: ViewInstance) => Json | void | Promise<Json | void>;

export function views(host: Host, router: Router, outcomes: OutcomeRoutes): Views {
  const live = new Map<InstanceId, Live>();
  const placementView = new Map<PlacementId, string>();
  const onMessage = new Map<string, MessageHandler>();
  const onSendText = new Map<string, SendTextHandler>();
  const onItemText = new Map<string, ItemTextHandler>();

  const post = (placement: PlacementId, instance: InstanceId) => async (message: Json, options?: CallOptions) => {
    checkMessage(message);
    await host.call("host.views.post", { placement, instance, data: message }, options);
  };

  // The page a message came from, as the backend's connect calls keep it.
  function instanceOf(l: Live): ViewInstance {
    return {
      instance: l.instance,
      placement: l.placement,
      view: l.view,
      from: l.from,
      get shown() {
        return live.get(l.instance)?.shown ?? false;
      },
      post: post(l.placement, l.instance),
    };
  }

  // One page of the daemon's list (host.views.watch).
  const listed = (i: ViewInstanceInfo): ViewInstance => ({
    instance: i.instance as InstanceId,
    placement: i.placement as PlacementId,
    view: i.view,
    from: branded(i.from),
    shown: i.shown,
    post: post(i.placement as PlacementId, i.instance as InstanceId),
  });

  // A page connecting, leaving, shown or hidden: the daemon tells the backend, which keeps who each page is for.
  router.all("view.connect", (p, from) => {
    const l: Live = {
      instance: p["instance"] as InstanceId,
      placement: p["placement"] as PlacementId,
      view: String(p["view"]),
      from: needFrom(from, "view.connect"),
      shown: p["shown"] !== false,
    };
    live.set(l.instance, l);
    placementView.set(l.placement, l.view);
    return null;
  });
  router.all("view.disconnect", (p) => {
    live.delete(p["instance"] as InstanceId);
    return null;
  });
  for (const [kind, shown] of [["view.shown", true], ["view.hidden", false]] as const) {
    router.all(kind, (p) => {
      const l = live.get(p["instance"] as InstanceId);
      if (l !== undefined) l.shown = shown;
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
    const answer: unknown = await handler({ id: String(p["id"] ?? ""), placement, from: needFrom(from, "sendText") });
    if (typeof answer === "string") return { text: answer };
    const a = answer as Partial<Record<keyof SendTextAnswer, unknown>> | null;
    if (
      a === null || typeof a !== "object" || typeof a.text !== "string" ||
      !["undefined", "string"].includes(typeof a.typed)
    ) {
      throw bad("onSendText answers a string, or { text, typed? } with both strings");
    }
    return a.typed === undefined ? { text: a.text } : { text: a.text, typed: a.typed };
  });

  router.all("itemText", async (p, from) => {
    const handler = onItemText.get(String(p["view"]));
    if (handler === undefined) {
      throw new AgentloftError("unavailable", "this view gives no item's text", { reason: "noHandler" });
    }
    const request = {
      key: String(p["key"]),
      placement: p["placement"] as PlacementId,
      from: needFrom(from, "itemText"),
    };
    const text: unknown = await handler(request);
    if (typeof text !== "string") throw bad("onItemText answers a string");
    // Half of a pair is no text to the daemon; neither is what a cut leaves of one.
    return { text: text.slice(0, ITEM_UNITS).toWellFormed() };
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
      // `null` on the wire clears it.
      setSendTo: (to, options) => set({ sendTo: to }, options),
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
          sendTo: options.sendTo,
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
      const r = await host.call<{ placements: PlacementInfo[] }>("host.views.list", {
        view: options?.view,
        project: options?.project,
      }, options);
      // Each placement carries the sub its close is signalled on (absent only when the backend is not running).
      return r.placements.map((p) =>
        handle({
          placement: p.placement as PlacementId,
          view: p.view,
          host: p.host as ViewHost,
          project: (p.project ?? host.project(options?.project)) as ProjectId,
          ...(p.key === undefined ? {} : { key: p.key }),
          ...(p.sub === undefined ? {} : { sub: p.sub }),
        })
      );
    },
    onMessage(view: string, handler: MessageHandler): Registration {
      if (onMessage.has(view)) throw bad(`the view ${view} has a message handler already: dispose it first`);
      onMessage.set(view, handler);
      return host.register(() => onMessage.delete(view));
    },
    watch(
      view: string,
      handler: (instances: readonly ViewInstance[]) => void,
      options?: CallOptions,
    ): Promise<Registration> {
      return watchState(
        host,
        "host.views.watch",
        { view },
        options,
        (s) => (Array.isArray(s) ? (s as ViewInstanceInfo[]) : []).map(listed),
        handler,
      );
    },
    onSendText(view: string, handler: SendTextHandler): Registration {
      if (onSendText.has(view)) throw bad(`the view ${view} has a send handler already: dispose it first`);
      onSendText.set(view, handler);
      return host.register(() => onSendText.delete(view));
    },
    onItemText(view: string, handler: ItemTextHandler): Registration {
      if (onItemText.has(view)) throw bad(`the view ${view} has an item handler already: dispose it first`);
      onItemText.set(view, handler);
      return host.register(() => onItemText.delete(view));
    },
    onSendOutcome(view: string, handler: (outcome: SendOutcome) => void): Registration {
      if (outcomes.byView.has(view)) throw bad(`the view ${view} has an outcome handler already: dispose it first`);
      outcomes.byView.set(view, handler);
      return host.register(() => {
        if (outcomes.byView.get(view) === handler) outcomes.byView.delete(view);
      });
    },
  };
}
