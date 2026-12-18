import type { Registration } from "../../../sdk/src/plugin/base.ts";
import type {
  FileChange,
  FileEntry,
  FileEvent,
  FileList,
  FileOptions,
  FilePlace,
  FileRead,
  FileRoot,
  Files,
  FileStat,
  FileWritten,
  ListOptions,
  ReadOptions,
  ReadOutsideOptions,
  WriteOptions,
} from "../../../sdk/src/plugin/ctx.ts";
import type { ProjectId, Revision } from "../../../sdk/src/plugin/from.ts";
import { bad, bytesOf, type Host, logError, sendBytes, signal, utf8 } from "./host.ts";

export const MAX_READ = 64 * 1024 * 1024;
export const MAX_OUTSIDE = 16 * 1024 * 1024;

export type WireRoot = { kind: "project"; project?: ProjectId } | { kind: "setting"; key: string; project?: ProjectId };

export function wireRoot(host: Host, root: FileRoot | undefined, project?: ProjectId): WireRoot {
  const p = host.project(project);
  if (root === undefined || root === "project") {
    return p === undefined ? { kind: "project" } : { kind: "project", project: p };
  }
  if (typeof root === "object" && typeof root.setting === "string" && root.setting !== "") {
    return p === undefined
      ? { kind: "setting", key: root.setting }
      : { kind: "setting", key: root.setting, project: p };
  }
  throw bad('root is "project" or { setting: <a folder setting\'s key> }');
}

/** A working folder for a child or a terminal: the place's root and path, as the daemon resolves them. */
export function wirePlace(
  host: Host,
  place: FilePlace | undefined,
  project?: ProjectId,
): { root: WireRoot; path: string } | undefined {
  if (place === undefined) return undefined;
  if (typeof place.path !== "string") throw bad("cwd is { root?, path }");
  return { root: wireRoot(host, place.root, project), path: place.path };
}

const path = (p: unknown): string => {
  if (typeof p !== "string") throw bad("a path is a string, relative to its root");
  return p;
};

function cap(max: number | undefined, limit: number): number {
  const m = max ?? limit;
  if (!Number.isInteger(m) || m <= 0 || m > limit) throw bad(`maxBytes is at most ${limit / 1024 / 1024} MiB`);
  return m;
}

type ReadAnswer = { revision: Revision; size: number; bytes?: string; stream?: number };

export function files(host: Host): Files {
  async function listAll(root: WireRoot, at: string): Promise<FileEntry[]> {
    const out: FileEntry[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await host.call<FileList>("host.files.list", { root, path: at, after, limit: 1000 });
      out.push(...page.entries);
      if (page.next === undefined) return out;
      after = page.next;
    }
  }

  return {
    async read(p: string, options?: ReadOptions): Promise<FileRead> {
      const max = cap(options?.maxBytes, MAX_READ);
      const root = wireRoot(host, options?.root, options?.project);
      const r = await host.call<ReadAnswer>(
        "host.files.read",
        { root, path: path(p), maxBytes: options?.maxBytes },
        options,
      );
      return { bytes: await bytesOf(host, r, max), revision: r.revision };
    },
    async write(p: string, data: Uint8Array | string, options?: WriteOptions): Promise<FileWritten> {
      const root = wireRoot(host, options?.root, options?.project);
      const body = await sendBytes(host, typeof data === "string" ? utf8(data) : data);
      const r = await host.call<{ revision: Revision }>(
        "host.files.write",
        { root, path: path(p), ...body, ifRevision: options?.ifRevision, private: options?.private },
        options,
      );
      return { revision: r.revision };
    },
    async list(p: string, options?: ListOptions): Promise<FileList> {
      const root = wireRoot(host, options?.root, options?.project);
      const r = await host.call<FileList>("host.files.list", {
        root,
        path: path(p),
        after: options?.after,
        limit: options?.limit,
      }, options);
      return {
        entries: r.entries,
        ...(r.next === undefined ? {} : { next: r.next }),
        ...(r.skipped === undefined ? {} : { skipped: r.skipped }),
      };
    },
    async stat(p: string, options?: FileOptions): Promise<FileStat | null> {
      const r = await host.call<{ stat: FileStat | null }>("host.files.stat", {
        root: wireRoot(host, options?.root, options?.project),
        path: path(p),
      }, options);
      return r.stat ?? null;
    },
    async watch(p: string, handler: (event: FileEvent) => void, options?: FileOptions): Promise<Registration> {
      const root = wireRoot(host, options?.root, options?.project);
      const at = path(p);
      const { sub } = await host.call<{ sub: number }>("host.files.watch", { root, path: at }, options);
      // `{ ready }` first: the watch is in place, so a listing made now misses nothing. Changes that come while it
      // runs are held and given after the snapshot (one may repeat what the snapshot shows; a change is idempotent).
      // `{ overflow }`: the system dropped changes; the folder is listed again and the plugin gets a fresh snapshot.
      let held: FileChange[] | null = [];
      let pendingEnd: (() => void) | undefined;
      let listing = false;
      let again = false;
      const deliver = (event: FileEvent) => {
        try {
          handler(event);
        } catch (e) {
          logError(e);
        }
      };
      const relist = (): void => {
        if (held === null) held = [];
        if (listing) {
          again = true;
          return;
        }
        listing = true;
        listAll(root, at).then(
          (entries) => {
            listing = false;
            if (again) {
              // Changes were dropped while this listing ran: it may be stale already.
              again = false;
              held = [];
              return relist();
            }
            deliver({ kind: "snapshot", entries });
            for (const c of held ?? []) deliver(c);
            held = null;
            pendingEnd?.();
          },
          (e) => {
            listing = false;
            logError(e);
            held = null;
            pendingEnd?.();
          },
        );
      };
      // The folder removed or moved away: `{ gone }`, after anything held, and the watch has ended.
      let gone = false;
      const reg = host.subscribe(sub, (data) => {
        const s = signal(data);
        if (gone) return;
        if (s.gone !== undefined) {
          gone = true;
          const end = () => {
            deliver({ kind: "gone" });
            reg.ended();
          };
          if (held === null) end();
          else pendingEnd = end;
        } else if (s.ready !== undefined || s.overflow !== undefined) {
          relist();
        } else if (s.change !== undefined) {
          const c = s.change as { name: string; entry?: FileEntry };
          const event: FileChange = c.entry === undefined
            ? { kind: "change", name: c.name }
            : { kind: "change", name: c.name, entry: c.entry };
          if (held !== null) held.push(event);
          else deliver(event);
        }
      });
      return reg;
    },
    async remove(p: string, options?: FileOptions): Promise<void> {
      await host.call(
        "host.files.remove",
        { root: wireRoot(host, options?.root, options?.project), path: path(p) },
        options,
      );
    },
    async rename(from: string, to: string, options?: FileOptions): Promise<void> {
      await host.call("host.files.rename", {
        root: wireRoot(host, options?.root, options?.project),
        from: path(from),
        to: path(to),
      }, options);
    },
    async readOutside(p: string, options?: ReadOutsideOptions): Promise<FileRead> {
      const max = cap(options?.maxBytes, MAX_OUTSIDE);
      const r = await host.call<ReadAnswer>(
        "host.files.readOutside",
        { path: path(p), maxBytes: options?.maxBytes },
        options,
      );
      return { bytes: await bytesOf(host, r, max), revision: r.revision };
    },
  };
}
