import type { CallOptions } from '../../../sdk/src/plugin/base.ts'
import type { AuthorizeOptions, OAuth, OAuthGrant, OAuthProvider, OAuthToken } from '../../../sdk/src/plugin/ctx.ts'
import { type Host, MAX_AUTHORIZE, bad } from './host.ts'

function checkProvider(p: OAuthProvider): void {
  for (const k of ['authUrl', 'tokenUrl'] as const) {
    if (typeof p?.[k] !== 'string' || !p[k].startsWith('https://')) throw bad(`provider.${k} must be an https URL`)
  }
  if (typeof p.clientId !== 'string' || p.clientId === '') throw bad('provider.clientId is required')
  if (!Array.isArray(p.scopes)) throw bad('provider.scopes is a list')
}

export function oauth(host: Host): OAuth {
  return {
    authorize(provider: OAuthProvider, options?: AuthorizeOptions): Promise<OAuthToken> {
      checkProvider(provider)
      const client = options?.client ?? host.rpc.current()?.client
      return host.call('host.oauth.authorize', { provider, client, project: options?.project }, options, MAX_AUTHORIZE)
    },
    refresh(grant: OAuthGrant, options?: CallOptions): Promise<OAuthToken> {
      return host.call('host.oauth.refresh', { grant }, options)
    },
    async forget(grant: OAuthGrant, options?: CallOptions): Promise<void> {
      await host.call('host.oauth.forget', { grant }, options)
    },
  }
}
