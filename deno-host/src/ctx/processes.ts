import type { CallOptions } from "../../../sdk/src/plugin/base.ts";
import type { ExecOptions, ExecResult, Processes, SpawnOptions } from "../../../sdk/src/plugin/ctx.ts";
import type { Child, ChildStatus } from "../../../sdk/src/plugin/handles.ts";
import { bad, decode, encode, type Host, outcome, utf8 } from "./host.ts";
import { wirePlace } from "./files.ts";

const argvOf = (argv: readonly string[]): string[] => {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
    throw bad("argv is a list of strings, the program first");
  }
  return [...argv];
};

type Spawned = { child: number; stdout: number; stderr: number; sub: number };

export function processes(host: Host): Processes {
  return {
    async spawn(argv: readonly string[], options?: SpawnOptions): Promise<Child> {
      const mode = options?.stdin ?? "null";
      if (mode !== "pipe" && mode !== "null") throw bad('stdin is "pipe" or "null"');
      const params = {
        argv: argvOf(argv),
        cwd: wirePlace(host, options?.cwd, options?.project),
        env: options?.env,
        project: options?.project,
      };
      // A piped stdin is a stream the host opens first and names in the spawn.
      const input = mode === "pipe" ? host.rpc.streams.write() : undefined;
      let r: Spawned;
      try {
        r = await host.call<Spawned>("host.processes.spawn", { ...params, stdin: input?.id }, options);
      } catch (e) {
        await input?.stream.abort(e).catch(() => {});
        throw e;
      }
      const status = outcome<ChildStatus>(
        host,
        r.sub,
        (
          s,
        ) => (s.exit === undefined
          ? undefined
          : { code: (s.exit as ChildStatus).code ?? null, signal: (s.exit as ChildStatus).signal ?? null }),
        { code: null, signal: null },
      );
      const stdout = host.rpc.streams.read(r.stdout);
      const stderr = host.rpc.streams.read(r.stderr);
      const stdin = input?.stream ?? null;
      const child = r.child;
      const ends = host.register(() => {
        stdout.cancel().catch(() => {});
        stderr.cancel().catch(() => {});
      });
      status.then(() => ends.dispose());
      return {
        stdin,
        stdout,
        stderr,
        status,
        async kill(sig?: string, call?: CallOptions): Promise<void> {
          await host.call("host.processes.kill", { child, signal: sig }, call);
        },
      };
    },
    async exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
      const input = options?.input === undefined
        ? undefined
        : encode(typeof options.input === "string" ? utf8(options.input) : options.input);
      const r = await host.call<
        { code: number | null; signal?: string; stdout: string; stderr: string; truncated: boolean }
      >(
        "host.processes.exec",
        {
          argv: argvOf(argv),
          cwd: wirePlace(host, options?.cwd, options?.project),
          env: options?.env,
          input,
          maxOutputBytes: options?.maxOutputBytes,
          project: options?.project,
        },
        options,
      );
      return {
        code: r.code ?? null,
        signal: r.signal ?? null,
        stdout: decode(r.stdout),
        stderr: decode(r.stderr),
        truncated: r.truncated,
      };
    },
    async which(name: string, options?: CallOptions): Promise<string | null> {
      const r = await host.call<{ path?: string }>("host.processes.which", { name }, options);
      return r.path ?? null;
    },
  };
}
