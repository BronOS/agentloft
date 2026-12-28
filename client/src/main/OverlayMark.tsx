// The bar's mark of overlays running out of sight: the overlay glyph and how many, with ▲ when one needs the person.
// Only while the stack is hidden and holds some; a click shows the top one, with the keys.

import { keyOf } from '@agentloft/sdk/keymap.ts'
import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { useWin } from '../context.ts'
import { where } from '../keys.ts'
import { Icon, Status } from '../ui/kit.tsx'
import { overlayName, showFromMark, useStack } from './Overlays.tsx'
import { outOfSight } from './stack.ts'
import { needsYou as needs } from './tabs.ts'

export function OverlayMark({ needsYou = needs }: { needsYou?: (t: TabInfo) => boolean }): ReactNode {
  const { layout, tabs, views, pages, rooms, files, guest, project } = useWin()
  const stack = useStack()
  if (guest || !project) return null
  const { count, needs: one } = outOfSight(stack, layout.overlays, tabs, needsYou)
  if (count === 0) return null
  const names = layout.overlays.flatMap((o) => ('terminal' in o ? (tabs.get(o.terminal)?.title ?? []) : overlayName(o, views, pages, rooms, files))).join(', ')
  const key = keyOf('overlays', where())
  return (
    <button
      type="button"
      className="tb ovhint"
      data-needs={one ? '' : undefined}
      aria-label={`${count} overlay${count > 1 ? 's' : ''} running out of sight${one ? ', one needs you' : ''}: ${names}. Show them`}
      title={`Overlays running out of sight: ${names}.${key ? ` ${key} shows them.` : ''}`}
      onClick={showFromMark}
    >
      <Icon name="window" />
      {count}
      {one ? <Status st="needs-you" label="needs you" /> : null}
    </button>
  )
}
