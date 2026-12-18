// The bar's slots: a plugin's one-line page in the top bar, 28 px high. A page in the bar has no header, so core puts
// a small button of its own before it: it names the plugin and opens core's menu (hide it, the plugin's settings). The owner's only: a guest sees views as tabs only.

import type { PlacementId } from '@agentloft/sdk/protocol.gen.ts'
import { useState, type ReactNode } from 'react'
import { useWin } from '../context.ts'
import { navigate } from '../router.ts'
import { Icon } from '../ui/kit.tsx'
import { ContextMenu, MenuItem, menuUnder, openOnRelease, type MenuAt } from '../ui/menu.tsx'
import { ViewPlace } from './ViewHost.tsx'

function Slot({ placement }: { placement: PlacementId }): ReactNode {
  const { views, actions } = useWin()
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const v = views.get(placement)
  const name = v?.pluginName ?? 'A plugin'
  return (
    <div className="slot wide-only" data-plugin={v?.plugin}>
      <button
        type="button"
        className="slot-by"
        aria-label={`${name}, in the bar`}
        title={`${name} (a plugin). Click for more.`}
        onClick={(e) => setMenu(menuUnder(e.currentTarget))}
        onContextMenu={(e) => {
          e.preventDefault()
          openOnRelease(e, setMenu)
        }}
      >
        <Icon name={v?.pluginIcon ?? 'puzzle'} />
      </button>
      <ViewPlace placement={placement} />
      <ContextMenu at={menu} label={`${name} in the bar`} onClose={() => setMenu(null)}>
        <div className="al-menu-cap">{name}</div>
        <MenuItem onSelect={() => actions.closeView(placement)}>
          <Icon name="minus" />
          <span className="al-lbl">Hide from the bar</span>
        </MenuItem>
        {v ? (
          <MenuItem onSelect={() => navigate({ page: 'settings', section: 'plugin', sub: v.plugin })}>
            <Icon name="gear" />
            <span className="al-lbl">{`${name} settings`}</span>
          </MenuItem>
        ) : null}
      </ContextMenu>
    </div>
  )
}

/** Every slot of the bar, in the layout's order. */
export function BarSlots(): ReactNode {
  const { layout, guest } = useWin()
  if (guest) return null
  return layout.slots.map((p) => <Slot key={p} placement={p} />)
}
