import type { ClientOptions, Links } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host } from "./host.ts";

export function links(host: Host): Links {
  return {
    async open(url: string, options?: ClientOptions): Promise<void> {
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw bad("only http and https pages open");
      const client = options?.client ?? host.rpc.current()?.client;
      if (client === undefined) {
        throw bad("no window to open it in: pass client, or call it from the handler of a click");
      }
      await host.call("host.links.open", { url, client }, options);
    },
  };
}
