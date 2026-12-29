import type { Json, Registration } from "../../../sdk/src/plugin/base.ts";
import type { From } from "../../../sdk/src/plugin/from.ts";
import type {
  EmitOptions,
  ServiceAvailability,
  ServiceCallOptions,
  ServiceClient,
  ServiceOptions,
  ServiceProvider,
  Services,
  UntypedService,
  UseOptions,
} from "../../../sdk/src/plugin/services.ts";
import { bad, type Host, needFrom, type Router, watchState } from "./host.ts";

const name = (n: unknown): string => {
  if (typeof n !== "string" || n === "") throw bad("a service name is a non-empty string");
  return n;
};

export function services(host: Host, router: Router): Services {
  type Listener = (event: string, data: Json, from: From) => void | Promise<void>;
  const listeners = new Map<string, { set: Set<Listener>; route: Registration }>();
  return {
    provide(n: string, impl: object): Registration {
      const table = impl as unknown as Record<string, unknown>;
      return router.on("service", "name", name(n), (p, from) => {
        const method = String(p["method"]);
        const fn = Object.hasOwn(table, method) ? table[method] : undefined;
        if (typeof fn !== "function") throw bad(`the service ${n} has no method "${method}"`);
        return (fn as (args: unknown, from: From) => unknown).call(impl, p["args"] ?? null, needFrom(from, "service"));
      });
    },
    use<S = UntypedService>(n: string, options?: UseOptions): ServiceClient<S> {
      const service = name(n);
      const { project, to } = options ?? {};
      if (to !== undefined && (typeof to !== "string" || (to as string) === "")) throw bad("to is a plugin's id");
      return new Proxy({} as ServiceClient<S>, {
        get(_t, method) {
          // Not thenable: `await ctx.services.use(...)` must give the client, not call a method named then.
          if (typeof method !== "string" || method === "then") return undefined;
          return async (args: Json, call?: ServiceCallOptions) => {
            const hand = call?.hand;
            if (hand !== undefined && typeof hand !== "boolean") throw bad("hand is true or false");
            const r = await host.call<{ result: Json }>(
              "host.services.call",
              {
                name: service,
                method,
                args: args ?? null,
                project: host.project(project),
                ...(to === undefined ? {} : { to }),
                ...(hand === undefined ? {} : { hand }),
              },
              call,
            );
            return r.result;
          };
        },
      });
    },
    async available(n: string, options?: ServiceOptions): Promise<ServiceProvider | null> {
      const r = await host.call<{ provider: ServiceProvider | null }>("host.services.available", {
        name: name(n),
        project: options?.project,
      }, options);
      return r.provider ?? null;
    },
    async collect(n: string, options?: ServiceOptions): Promise<ServiceProvider[]> {
      const r = await host.call<{ providers: ServiceProvider[] }>("host.services.collect", {
        name: name(n),
        project: options?.project,
      }, options);
      return r.providers;
    },
    on(n: string, handler: (event: string, data: Json, from: From) => void | Promise<void>): Registration {
      const key = name(n);
      let entry = listeners.get(key);
      if (entry === undefined) {
        const set = new Set<Listener>();
        const route = router.on("serviceEvent", "name", key, async (p, given) => {
          const from = needFrom(given, "serviceEvent");
          for (const fn of [...set]) await fn(String(p["event"]), (p["data"] ?? null) as Json, from);
          return null;
        });
        entry = { set, route };
        listeners.set(key, entry);
      }
      const e = entry;
      e.set.add(handler);
      return host.register(() => {
        e.set.delete(handler);
        if (e.set.size === 0 && listeners.get(key) === e) {
          listeners.delete(key);
          e.route.dispose();
        }
      });
    },
    async emit(n: string, event: string, data: Json, options?: EmitOptions): Promise<void> {
      if (typeof event !== "string" || event === "") throw bad("an event name is a non-empty string");
      await host.call(
        "host.services.emit",
        { name: name(n), event, data, to: options?.to, project: options?.project },
        options,
      );
    },
    watch(n: string, handler: (state: ServiceAvailability) => void, options?: ServiceOptions): Promise<Registration> {
      const map = (s: unknown): ServiceAvailability => {
        const o = (s ?? null) as { provider?: ServiceProvider | null; plugin?: unknown } | null;
        if (o === null) return { available: null };
        return { available: "plugin" in o ? (o as ServiceProvider) : (o.provider ?? null) };
      };
      return watchState(
        host,
        "host.services.watch",
        { name: name(n), project: options?.project },
        options,
        map,
        handler,
      );
    },
  };
}
