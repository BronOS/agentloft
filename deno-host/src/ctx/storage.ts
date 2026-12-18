import type { CallOptions, Json, Registration } from "../../../sdk/src/plugin/base.ts";
import type {
  Storage,
  Store,
  StoreDeleteOptions,
  StoreEntry,
  StoreEvent,
  StoreKey,
  StoreKeys,
  StoreListOptions,
  StoreWatchOptions,
  StoreWriteOptions,
  StoreWritten,
} from "../../../sdk/src/plugin/ctx.ts";
import type { ProjectId, Revision } from "../../../sdk/src/plugin/from.ts";
import { bad, type Host, logError, signal } from "./host.ts";

type Scope = { scope: "app" } | { scope: "project"; project?: ProjectId };

const key = (k: unknown): string => {
  if (typeof k !== "string" || k === "") throw bad("a key is a non-empty string");
  return k;
};

function store(host: Host, scope: Scope): Store {
  return {
    async get(k: string, options?: CallOptions): Promise<StoreEntry | null> {
      const r = await host.call<{ value?: Json; revision?: Revision }>("host.storage.get", {
        store: scope,
        key: key(k),
      }, options);
      return r.revision === undefined ? null : { value: r.value ?? null, revision: r.revision };
    },
    async set(k: string, value: Json, options?: StoreWriteOptions): Promise<StoreWritten> {
      if (value === undefined) throw bad("a stored value is JSON; use delete to remove a key");
      const r = await host.call<{ revision: Revision }>(
        "host.storage.set",
        { store: scope, key: key(k), value, ifRevision: options?.ifRevision },
        options,
      );
      return { revision: r.revision };
    },
    async delete(k: string, options?: StoreDeleteOptions): Promise<void> {
      await host.call("host.storage.delete", { store: scope, key: key(k), ifRevision: options?.ifRevision }, options);
    },
    async list(options?: StoreListOptions): Promise<StoreKeys> {
      const r = await host.call<StoreKeys>(
        "host.storage.list",
        { store: scope, prefix: options?.prefix, after: options?.after, limit: options?.limit },
        options,
      );
      return r.next === undefined ? { keys: r.keys } : { keys: r.keys, next: r.next };
    },
    async watch(handler: (event: StoreEvent) => void, options?: StoreWatchOptions): Promise<Registration> {
      const { sub } = await host.call<{ sub: number }>(
        "host.storage.watch",
        { store: scope, prefix: options?.prefix },
        options,
      );
      return host.subscribe(sub, (data) => {
        const s = signal(data);
        let event: StoreEvent | undefined;
        if (s.snapshot !== undefined) {
          const snap = s.snapshot as { keys?: readonly StoreKey[] } | readonly StoreKey[];
          event = {
            kind: "snapshot",
            keys: Array.isArray(snap) ? snap : ((snap as { keys?: readonly StoreKey[] }).keys ?? []),
          };
        } else if (s.change !== undefined) {
          const c = s.change as { key: string; revision?: Revision };
          event = c.revision === undefined
            ? { kind: "change", key: c.key }
            : { kind: "change", key: c.key, revision: c.revision };
        }
        if (event === undefined) return;
        try {
          handler(event);
        } catch (e) {
          logError(e);
        }
      });
    },
  };
}

export function storage(host: Host): Storage {
  const app = store(host, { scope: "app" });
  return {
    app,
    project(id?: ProjectId): Store {
      const project = host.project(id);
      return store(host, project === undefined ? { scope: "project" } : { scope: "project", project });
    },
  };
}
