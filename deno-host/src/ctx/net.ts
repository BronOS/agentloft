import type { Fetched, FetchOptions, Net, ServerOptions, ServerRequest } from "../../../sdk/src/plugin/ctx.ts";
import { bad, bytesOf, type Host, MAX_SERVER } from "./host.ts";

export const MAX_FETCH = 16 * 1024 * 1024;
/** What a request to a server holds: the link takes 1 MiB a message, with the rest of the call. */
export const MAX_SENT = 900 * 1024;

type Answer = { status: number; type?: string; bytes?: string; stream?: number };

function most(options?: FetchOptions): number {
  const max = options?.maxBytes ?? MAX_FETCH;
  if (!Number.isInteger(max) || max <= 0 || max > MAX_FETCH) throw bad("maxBytes is at most 16 MiB");
  return max;
}

async function fetched(host: Host, r: Answer, max: number): Promise<Fetched> {
  const bytes = await bytesOf(host, r, max);
  return r.type === undefined ? { status: r.status, bytes } : { status: r.status, type: r.type, bytes };
}

export function net(host: Host): Net {
  return {
    async fetchPublic(url: string, options?: FetchOptions): Promise<Fetched> {
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw bad("fetchPublic takes an http or https URL");
      const max = most(options);
      const r = await host.call<Answer>("host.net.fetchPublic", { url, maxBytes: options?.maxBytes }, options);
      return await fetched(host, r, max);
    },
    async server(setting: string, request: ServerRequest, options?: ServerOptions): Promise<Fetched> {
      const max = most(options);
      const body = request.json === undefined ? undefined : JSON.stringify(request.json);
      if (body !== undefined && new TextEncoder().encode(body).length > MAX_SENT) {
        throw bad("a request to a server holds at most 900 KiB");
      }
      const r = await host.call<Answer>(
        "host.net.server",
        {
          setting,
          method: body === undefined ? "GET" : "POST",
          path: request.path,
          body,
          bearer: request.bearer,
          maxBytes: options?.maxBytes,
          project: options?.project,
        },
        options,
        MAX_SERVER,
      );
      return await fetched(host, r, max);
    },
  };
}
