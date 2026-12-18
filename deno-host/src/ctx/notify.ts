import type { NotifyOptions } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host } from "./host.ts";

export function notify(host: Host): (text: string, options?: NotifyOptions) => Promise<void> {
  return async (text, options) => {
    if (typeof text !== "string" || text === "") throw bad("a notice needs text");
    await host.call(
      "host.notify",
      { text, level: options?.level, project: options?.project, client: options?.client },
      options,
    );
  };
}
