// What a plugin may do, as the daemon words it: drawn in the daemon's order, each line its own text. The client adds no
// words of its own per capability, so what the owner approves is exactly what the daemon will allow.

import type { ReactNode } from 'react'
import { ICONS, type IconName } from '../../ui/icons.ts'
import { Icon } from '../../ui/kit.tsx'
import type { Permission } from './shapes.ts'

const TONE_ICON: Record<Permission['tone'], IconName> = { run: 'warn', write: 'pen', net: 'globe', page: 'info', read: 'eye', other: 'info' }

function iconOf(p: Permission): IconName {
  return p.icon && p.icon in ICONS ? (p.icon as IconName) : TONE_ICON[p.tone]
}

export function PermList({ perms, compact }: { perms: readonly Permission[]; compact?: boolean }): ReactNode {
  return (
    <ul className={`perms${compact ? ' compact' : ''}`}>
      {perms.map((p) => (
        <li key={p.key} data-tone={p.tone} data-new={p.new ? '' : undefined}>
          <Icon name={iconOf(p)} />
          <span className="pw">
            <span className="pt">
              {p.text.map((t, i) => (typeof t === 'string' ? <span key={i}>{t}</span> : <code key={i}>{t.code}</code>))}
            </span>
            {p.more ? <small>{p.more}</small> : null}
          </span>
          {p.new ? (
            <span className="al-chip" data-tone="warn">
              New
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  )
}
