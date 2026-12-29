import type { Registration } from "../../../sdk/src/plugin/base.ts";
import type {
  ClientOptions,
  FileChange,
  FileEntry,
  FileEvent,
  FileList,
  FileOptions,
  FilePlace,
  FileRead,
  FileRoot,
  Files,
  FilesFound,
  FileStat,
  FileWritten,
  ListOptions,
  OpenFileOptions,
  OpenOwnOptions,
  OwnFile,
  OwnFiles,
  ReadOptions,
  ReadOutsideOptions,
  SearchOptions,
  ShowFileOptions,
  TrashOptions,
  WriteOptions,
} from "../../../sdk/src/plugin/ctx.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import type { ProjectId, Revision } from "../../../sdk/src/plugin/from.ts";
import {
  bad,
  bytesOf,
  decode,
  encode,
  type Host,
  logError,
  MAX_AUTHORIZE,
  type Router,
  sendBytes,
  signal,
  utf8,
} from "./host.ts";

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

/** The window of the person's act: the one named, or the cause's. */
function windowOf(host: Host, options: ClientOptions | undefined): number {
  const client = options?.client ?? host.rpc.current()?.client;
  if (client === undefined) throw bad("no window to do it in: pass client, or call it from the handler of a click");
  return client;
}

type ReadAnswer = { revision: Revision; size: number; bytes?: string; stream?: number };

/** A file of a project and the window that is to do something with it. */
export function shown(host: Host, p: string, options?: ShowFileOptions) {
  const project = host.project(options?.project);
  return { path: path(p), client: windowOf(host, options), ...(project === undefined ? {} : { project }) };
}

/** What a plugin says of its own file, with nothing else it may have put there. */
function ownFile(f: OwnFile): OwnFile {
  if (typeof f?.name !== "string" || typeof f.revision !== "string" || !Number.isSafeInteger(f.size)) {
    throw bad("a file of your own has a name, a size and a revision");
  }
  const { name, within, size, revision, write } = f;
  return { name, ...(within === undefined ? {} : { within }), size, revision, write: write === true };
}

function ownKey(key: string): string {
  if (typeof key !== "string" || !/^[\w.-]{1,100}$/.test(key)) {
    throw bad("a file's key is 1 to 100 letters, digits, dots, dashes or underscores");
  }
  return key;
}

export function files(host: Host, router: Router): Files {
  let own: OwnFiles | null = null;
  const provided = (): OwnFiles => {
    if (own === null) {
      throw new AgentloftError("unavailable", "the plugin provides no files of its own", { reason: "noHandler" });
    }
    return own;
  };
  const stat = async (of: OwnFiles, key: string) => {
    const is = ownFile(await of.stat(key));
    return { ...is, write: is.write && of.write !== undefined };
  };
  router.all("ownFile.stat", (p) => stat(provided(), String(p["key"])));
  router.all("ownFile.read", async (p) => {
    const part = { at: Number(p["at"]), length: Number(p["length"]), revision: String(p["revision"]) };
    return { bytes: encode(await provided().read(String(p["key"]), part)) };
  });
  router.all("ownFile.write", async (p) => {
    const of = provided();
    if (of.write === undefined) throw new AgentloftError("refused", "the plugin's own files are read only");
    return ownFile(await of.write(String(p["key"]), decode(String(p["bytes"])), { revision: String(p["revision"]) }));
  });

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

  const show = (p: string, options?: ShowFileOptions) => shown(host, p, options);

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
        ignored: options?.ignored,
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
    async makeFolder(p: string, options?: FileOptions): Promise<void> {
      await host.call(
        "host.files.makeFolder",
        { root: wireRoot(host, options?.root, options?.project), path: path(p) },
        options,
      );
    },
    async search(words: string, options?: SearchOptions): Promise<FilesFound> {
      if (typeof words !== "string") throw bad("the words are a string");
      const r = await host.call<FilesFound>("host.files.search", {
        root: wireRoot(host, options?.root, options?.project),
        words,
        limit: options?.limit,
        ignored: options?.ignored,
      }, options);
      return { files: r.files, more: r.more };
    },
    async trash(p: string, options?: TrashOptions): Promise<boolean> {
      const root = wireRoot(host, options?.root, options?.project);
      const params = { root, path: path(p), client: windowOf(host, options) };
      const r = await host.call<{ trashed: boolean }>("host.files.trash", params, options, MAX_AUTHORIZE);
      return r.trashed;
    },
    async open(p: string, options?: OpenFileOptions): Promise<void> {
      const { line, place, keep } = options ?? {};
      await host.call("host.files.open", { ...show(p, options), line, place, keep }, options);
    },
    async openWith(p: string, options?: ShowFileOptions): Promise<void> {
      await host.call("host.files.openWith", show(p, options), options);
    },
    async reveal(p: string, options?: ShowFileOptions): Promise<void> {
      await host.call("host.files.reveal", show(p, options), options);
    },
    async showTypes(options?: ClientOptions): Promise<void> {
      await host.call("host.files.showTypes", { client: windowOf(host, options) }, options);
    },
    provideOwn(of: OwnFiles): Registration {
      if (typeof of?.stat !== "function" || typeof of.read !== "function") {
        throw bad("your own files need stat and read");
      }
      if (own !== null) throw bad("your own files are provided already: dispose that first");
      own = of;
      return host.register(() => {
        if (own === of) own = null;
      });
    },
    async openOwn(key: string, options?: OpenOwnOptions): Promise<void> {
      const { place, keep } = options ?? {};
      const at = { project: host.project(options?.project), client: windowOf(host, options) };
      await host.call("host.files.openOwn", { ...at, key: ownKey(key), place, keep }, options);
    },
    async saveOwn(key: string, options?: ShowFileOptions): Promise<void> {
      const at = { project: host.project(options?.project), client: windowOf(host, options) };
      await host.call("host.files.saveOwn", { ...at, key: ownKey(key) }, options);
    },
    async ownChanged(key: string): Promise<void> {
      await host.call("host.files.ownChanged", { key: ownKey(key) });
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
