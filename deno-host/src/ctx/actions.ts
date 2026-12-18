import type { CallOptions, Registration } from '../../../sdk/src/plugin/base.ts'
import type { ActionTarget, ActionUpdate, Actions, ProjectOptions } from '../../../sdk/src/plugin/ctx.ts'
import type { From } from '../../../sdk/src/plugin/from.ts'
import { type Host, type Router, bad, needFrom, watchState } from './host.ts'

const name = (n: unknown): string => {
  if (typeof n !== 'string' || n === '') throw bad('an action is named by its id in the manifest')
  return n
}

export function actions(host: Host, router: Router): Actions {
  return {
    on(action: string, handler: (target: ActionTarget, from: From) => void | Promise<void>): Registration {
      return router.on('action', 'action', name(action), async (p, from) => {
        await handler(p['target'] as ActionTarget, needFrom(from, 'action'))
        return null
      })
    },
    async update(action: string, update: ActionUpdate, options?: ProjectOptions): Promise<void> {
      const { target, badge, ...rest } = update ?? {}
      // The wire's badge is text, `""` to clear it.
      const state = badge === undefined ? rest : { ...rest, badge: badge === null ? '' : String(badge) }
      await host.call('host.actions.update', { action: name(action), target, state, project: options?.project }, options)
    },
    watch(action: string, handler: (targets: readonly ActionTarget[]) => void, options?: CallOptions): Promise<Registration> {
      const map = (s: unknown) => (Array.isArray(s) ? s : ((s as { targets?: ActionTarget[] }).targets ?? [])) as readonly ActionTarget[]
      return watchState(host, 'host.actions.watch', { action: name(action) }, options, map, handler)
    },
  }
}
