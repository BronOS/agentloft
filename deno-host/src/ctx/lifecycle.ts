import type { CallOptions, Registration } from "../../../sdk/src/plugin/base.ts";
import type { Lifecycle } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host } from "./host.ts";

export function lifecycle(host: Host): Lifecycle {
  return {
    async hold(reason: string, options?: CallOptions): Promise<Registration> {
      if (typeof reason !== "string" || reason.trim() === "") {
        throw bad("a hold needs a reason (it is shown on the plugin page)");
      }
      const { hold } = await host.call<{ hold: number }>("host.hold", { reason }, options);
      return host.register(() => {
        if (!host.stopped) host.rpc.call("host.release", { hold }).catch(() => {});
      });
    },
  };
}
