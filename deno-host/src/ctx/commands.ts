import type { CommandCall, CommandResult, Commands } from "../../../sdk/src/plugin/ctx.ts";
import type { Registration } from "../../../sdk/src/plugin/base.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import { bad, decode, encode, type Host, needFrom, type Router, utf8 } from "./host.ts";

/** 1 MiB each way. */
export const MAX_COMMAND_OUTPUT = 1024 * 1024;

const bytes = (v: string | Uint8Array | undefined): Uint8Array =>
  v === undefined ? new Uint8Array(0) : typeof v === "string" ? utf8(v) : v;

export function commands(host: Host, router: Router): Commands {
  return {
    register(name: string, handler: (call: CommandCall) => CommandResult | Promise<CommandResult>): Registration {
      if (typeof name !== "string" || name === "") throw bad("a command needs a name");
      const declared = host.info.commands;
      if (declared !== undefined && !declared.includes(name)) {
        throw bad(`the manifest declares no command "${name}" (it has: ${declared.join(", ") || "none"})`);
      }
      return router.on("command", "name", name, async (p, from, signal) => {
        const call: CommandCall = {
          argv: (p["argv"] as string[] | undefined) ?? [],
          stdin: typeof p["stdin"] === "string" ? decode(p["stdin"]) : null,
          cwd: String(p["cwd"] ?? ""),
          from: needFrom(from, "command"),
          signal,
        };
        const r = (await handler(call)) ?? {};
        const stdout = bytes(r.stdout);
        const stderr = bytes(r.stderr);
        if (stdout.length > MAX_COMMAND_OUTPUT || stderr.length > MAX_COMMAND_OUTPUT) {
          throw new AgentloftError("limited", `aloft ${name}: output is at most 1 MiB each way`, { reason: "tooBig" });
        }
        const code = r.code ?? 0;
        if (!Number.isInteger(code) || code < 0 || code > 255) {
          throw bad("an exit code is a whole number from 0 to 255");
        }
        const answer = { stdout: encode(stdout), stderr: encode(stderr), code };
        // The daemon checks it: only for variables the caller named, and only when it typed a command.
        return r.run ? { ...answer, run: { env: { ...r.run.env }, hide: [...(r.run.hide ?? [])] } } : answer;
      });
    },
  };
}
