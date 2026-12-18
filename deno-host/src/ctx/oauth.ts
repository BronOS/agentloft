import type { CallOptions } from "../../../sdk/src/plugin/base.ts";
import type { AuthorizeOptions, OAuth, OAuthGrant, OAuthProvider, OAuthToken } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host, MAX_AUTHORIZE } from "./host.ts";

function checkProvider(p: OAuthProvider): void {
  for (const k of ["authUrl", "tokenUrl"] as const) {
    // The daemon holds the scheme rule (https, or http only to a test daemon's own server): not repeated here.
    if (typeof p?.[k] !== "string" || p[k] === "") throw bad(`provider.${k} is a URL`);
  }
  if (typeof p.clientId !== "string" || p.clientId === "") throw bad("provider.clientId is required");
  if (!Array.isArray(p.scopes)) throw bad("provider.scopes is a list");
}

export function oauth(host: Host): OAuth {
  return {
    authorize(provider: OAuthProvider, options?: AuthorizeOptions): Promise<OAuthToken> {
      checkProvider(provider);
      const client = options?.client ?? host.rpc.current()?.client;
      return host.call("host.oauth.authorize", { provider, client, project: options?.project }, options, MAX_AUTHORIZE);
    },
    refresh(grant: OAuthGrant, options?: CallOptions): Promise<OAuthToken> {
      return host.call("host.oauth.refresh", { grant }, options);
    },
    async forget(grant: OAuthGrant, options?: CallOptions): Promise<void> {
      await host.call("host.oauth.forget", { grant }, options);
    },
  };
}
