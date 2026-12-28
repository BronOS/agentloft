import type { ShowFileOptions, Transfers } from "../../../sdk/src/plugin/ctx.ts";
import { shown } from "./files.ts";
import type { Host } from "./host.ts";

export function transfers(host: Host): Transfers {
  return {
    async offer(path: string, options?: ShowFileOptions): Promise<void> {
      await host.call("host.transfers.offer", shown(host, path, options), options);
    },
  };
}
