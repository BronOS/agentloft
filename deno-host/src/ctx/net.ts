import type { Fetched, FetchOptions, Net } from "../../../sdk/src/plugin/ctx.ts";
import { bad, bytesOf, type Host } from "./host.ts";

export const MAX_FETCH = 16 * 1024 * 1024;

export function net(host: Host): Net {
  return {
    async fetchPublic(url: string, options?: FetchOptions): Promise<Fetched> {
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw bad("fetchPublic takes an http or https URL");
      const max = options?.maxBytes ?? MAX_FETCH;
      if (!Number.isInteger(max) || max <= 0 || max > MAX_FETCH) throw bad("maxBytes is at most 16 MiB");
      const r = await host.call<{ status: number; type?: string; bytes?: string; stream?: number }>(
        "host.net.fetchPublic",
        { url, maxBytes: options?.maxBytes },
        options,
      );
      const bytes = await bytesOf(host, r, max);
      return r.type === undefined ? { status: r.status, bytes } : { status: r.status, type: r.type, bytes };
    },
  };
}
