import type { CallOptions, Registration } from "../../../sdk/src/plugin/base.ts";
import type { ProjectOptions, TerminalInfo, TerminalOpenOptions, Terminals } from "../../../sdk/src/plugin/ctx.ts";
import type { RevealOptions, TerminalEnded, TerminalHandle } from "../../../sdk/src/plugin/handles.ts";
import type { TerminalId } from "../../../sdk/src/plugin/from.ts";
import { bad, type Host, outcome, watchState } from "./host.ts";
import { wirePlace } from "./files.ts";

const list = (s: unknown) =>
  (Array.isArray(s) ? s : ((s as { terminals?: TerminalInfo[] }).terminals ?? [])) as readonly TerminalInfo[];

export function terminals(host: Host): Terminals {
  return {
    async open(options: TerminalOpenOptions): Promise<TerminalHandle> {
      const launch = options?.launch;
      if (launch !== "shell" && !(Array.isArray(launch?.argv) && launch.argv.length > 0)) {
        throw bad('launch is "shell" or { argv: [program, ...args] }');
      }
      const wireLaunch = launch === "shell" ? { kind: "shell" } : { kind: "command", argv: [...launch.argv] };
      const r = await host.call<{ terminal: TerminalId; sub: number }>(
        "host.terminals.open",
        {
          project: host.project(options.project),
          launch: wireLaunch,
          cwd: wirePlace(host, options.cwd, options.project),
          title: options.title,
          place: options.place,
          key: options.key,
          focus: options.focus,
        },
        options,
      );
      const ended = outcome<TerminalEnded>(
        host,
        r.sub,
        // `ended { code }` when its program ends; `closed` when the tab goes first (its program never reported an end).
        (s) =>
          s.ended !== undefined
            ? { code: (s.ended as TerminalEnded).code ?? null }
            : s.closed !== undefined
            ? { code: null }
            : undefined,
        { code: null },
      );
      return { terminal: r.terminal, ended };
    },
    async close(terminal: TerminalId, options?: CallOptions): Promise<void> {
      await host.call("host.terminals.close", { terminal }, options);
    },
    async list(options?: ProjectOptions): Promise<TerminalInfo[]> {
      const r = await host.call<{ terminals: TerminalInfo[] }>("host.terminals.list", {
        project: host.project(options?.project),
      }, options);
      return r.terminals;
    },
    watch(handler: (terminals: readonly TerminalInfo[]) => void, options?: ProjectOptions): Promise<Registration> {
      return watchState(
        host,
        "host.terminals.watch",
        { project: host.project(options?.project) },
        options,
        list,
        handler,
      );
    },
    async reveal(terminal: TerminalId, options: RevealOptions): Promise<void> {
      if (options?.client === undefined) throw bad("reveal needs the window: { client }");
      await host.call("host.terminals.reveal", { terminal, client: options.client }, options);
    },
  };
}
