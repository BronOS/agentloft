// The `ctx` a plugin's `activate` gets: one thin namespace a file over the host's runtime core (rpc.ts). Nothing
// here is a rule of the app; the daemon checks every call. `createContext` is called once a host, after
// `host.ready`; `release` at stop ends every registration, watch and handle the plugin still holds.

import type { Agents, Ctx, Log } from "../../../sdk/src/plugin/ctx.ts";
import type { Json } from "../../../sdk/src/plugin/base.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import { branded, Host, type HostInfo, Router, type Rpc } from "./host.ts";
import { actions } from "./actions.ts";
import { blobs } from "./blobs.ts";
import { commands } from "./commands.ts";
import { files } from "./files.ts";
import { lifecycle } from "./lifecycle.ts";
import { links } from "./links.ts";
import { net } from "./net.ts";
import { notify } from "./notify.ts";
import { oauth } from "./oauth.ts";
import { processes } from "./processes.ts";
import { projects } from "./projects.ts";
import { secrets } from "./secrets.ts";
import { services } from "./services.ts";
import { settings } from "./settings.ts";
import { storage } from "./storage.ts";
import { terminals } from "./terminals.ts";
import { timers } from "./timers.ts";
import { transfers } from "./transfers.ts";
import { views } from "./views.ts";

export type { HostInfo, Rpc } from "./host.ts";
export { toError } from "./host.ts";

/** The SDK version this host library is. */
export const SDK_VERSION = "1.0.0-dev";

export interface Context {
  readonly ctx: Ctx;
  /** At stop: every handler, watch, hold and handle the plugin registered ends; later calls reject `cancelled`. */
  release(): void;
}

/** A namespace kept for a later version: every call answers `unavailable`. */
function reserved(name: string): object {
  return new Proxy(Object.freeze({}), {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      return () =>
        Promise.reject(
          new AgentloftError("unavailable", `ctx.${name} comes in a later version`, { reason: "reserved" }),
        );
    },
  });
}

function log(): Log {
  // stderr is the plugin's log; the host writes it to the log file the plugin page shows.
  const line = (level: string) => (message: string, fields?: Readonly<Record<string, Json>>) => {
    let tail = "";
    if (fields !== undefined) {
      try {
        tail = ` ${JSON.stringify(fields)}`;
      } catch {
        tail = " [fields not JSON]";
      }
    }
    console.error(`${level} ${String(message)}${tail}`);
  };
  return { debug: line("debug"), info: line("info"), warn: line("warn"), error: line("error") };
}

export function createContext(rpc: Rpc, info: HostInfo): Context {
  const host = new Host(rpc, info);
  const router = new Router(host);
  const plugin = { ...host.info.plugin, sdk: SDK_VERSION };
  const ctx: Ctx = Object.freeze({
    plugin,
    ...(host.info.project === undefined ? {} : { project: host.info.project }),
    log: log(),
    origin: () => branded(rpc.current()),
    notify: notify(host),
    lifecycle: lifecycle(host),
    storage: storage(host),
    secrets: secrets(host),
    settings: settings(host),
    oauth: oauth(host),
    services: services(host, router),
    views: views(host, router),
    actions: actions(host, router),
    terminals: terminals(host),
    processes: processes(host),
    commands: commands(host, router),
    timers: timers(host, router),
    transfers: transfers(host),
    projects: projects(host),
    files: files(host),
    net: net(host),
    links: links(host),
    blobs: blobs(host),
    // Until the agents namespace is built, every call answers `unavailable` as a reserved one does.
    agents: reserved("agents") as Agents,
    rooms: reserved("rooms"),
  });
  return {
    ctx,
    release() {
      host.release();
      router.release();
    },
  };
}
