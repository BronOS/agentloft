// A plugin's own settings, on its page in Settings: a view of its own, sized to its page. Loaded with Settings.

import type { PlacementId } from '@agentloft/sdk/protocol.gen.ts'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp } from '../context.ts'
import { Hosts } from './frames.ts'
import { HostsContext, ViewLayer, ViewPlace } from './ViewHost.tsx'

/** A settings view's card: as tall as its page says its content is, within these; past the most, the page scrolls. */
export const SETTINGS_VIEW_MIN = 48
export const SETTINGS_VIEW_MAX = 800

/** A plugin's standing settings view, on its settings page under its rows: core's heading names it, the page is
 * drawn in core's card by a layer of its own. */
export function SettingsView({ placement }: { placement: PlacementId }): ReactNode {
  const { model } = useApp()
  const [hosts] = useState(() => new Hosts())
  const said = useSyncExternalStore(
    (l) => hosts.subscribe(l),
    () => hosts.height(placement),
  )
  const v = model.views[placement]
  const name = v?.title || 'Its own settings'
  return (
    <HostsContext.Provider value={hosts}>
      <section className="al-set-group sv-group" aria-label={name}>
        <div className="al-set-head">
          <div>
            <h2>{name}</h2>
            <p>{`Drawn by ${v?.pluginName ?? 'the plugin'}.`}</p>
          </div>
        </div>
        <div className="al-set-card sv" data-plugin={v?.plugin}>
          <ViewPlace placement={placement} {...(said === null ? {} : { height: Math.min(SETTINGS_VIEW_MAX, Math.max(SETTINGS_VIEW_MIN, said)) })} />
        </div>
        {/* Inside the group, so the next group keeps its space after this one, and part of what scrolls, so that the wheel over the
            page scrolls Settings once the page itself has nothing to scroll. */}
        <ViewLayer placements={[placement]} className="along" />
      </section>
    </HostsContext.Provider>
  )
}
