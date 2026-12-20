// The isolated mark: an agent started from a guest's work runs in its isolated mode. The owner's only: a guest's
// window shows no mark (their own work started it; the words are for the owner).

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, type ReactNode } from 'react'
import { App, WinContext } from '../context.ts'
import { Icon } from '../ui/kit.tsx'

/** A guest's window, by the window when there is one, else the app; with neither, as a guest (nothing shown). */
function useGuest(): boolean {
  const win = useContext(WinContext)
  const app = useContext(App)
  return win?.guest ?? app?.guest ?? true
}

const words = (label: string) =>
  `It started from work a guest began, so it runs in ${label}’s isolated mode, without your skills. It stays isolated, also after a restart.`

/** On the pane header in a split, above the text in a lone tab. */
export function IsoChip({ tab }: { tab: TabInfo }): ReactNode {
  const guest = useGuest()
  if (guest || !tab.agent?.isolated) return null
  return (
    <span className="al-chip iso" title={words(tab.agent.label)}>
      <Icon name="shield" />
      isolated
    </span>
  )
}

/** On the tab, after its title. */
export function IsoShield({ tab }: { tab: TabInfo }): ReactNode {
  const guest = useGuest()
  if (guest || !tab.agent?.isolated) return null
  return (
    <span className="iso-shield" title={words(tab.agent.label)}>
      <Icon name="shield" label="isolated" />
    </span>
  )
}
