import type { ClientOptions, Transfers } from "../../../sdk/src/plugin/ctx.ts";
import type { Host } from "./host.ts";

export function transfers(host: Host): Transfers {
  return {
    async offer(path: string, options?: ClientOptions): Promise<void> {
      await host.call("host.transfers.offer", { path, client: options?.client ?? host.rpc.current()?.client }, options);
    },
  };
}
