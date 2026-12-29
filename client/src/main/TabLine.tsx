// The row of tabs: the tabs, +, and the count of all of them when the row overflows. It is the head of the centre's card,
// as every thing in a panel has a head (ADR 0066); on a phone it is drawn over the card. It is one place in the page at every
// width, so a rename, the focus and the row's scroll outlast a window that becomes a phone's. A guest has the shared tabs, and
// no +.

import { useCallback, useState, type ReactNode } from 'react'
import { useApp, useWin } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { entryLaunch } from './entries.ts'
import { openEntryByKey } from './Overlays.tsx'
import { PlusMenu } from './PlusMenu.tsx'
import { TabRow } from './TabRow.tsx'
import './bar.css'

export function TabLine(): ReactNode {
  const { model } = useApp()
  const w = useWin()
  const { project, guest, ask } = w
  const [overflow, setOverflow] = useState(false)
  const onOverflow = useCallback((over: boolean) => setOverflow(over), [])
  if (!project) return null
  const all = model.tabs[project.id]?.length ?? 0
  return (
    <div className="tabline">
      <TabRow onOverflow={onOverflow} />
      {guest ? null : (
        <PlusMenu
          project={project}
          trigger={(t) => (
            <button type="button" className="plus" aria-label="New tab" title="New tab" {...t}>
              <Icon name="plus" />
            </button>
          )}
          onOpen={(e) => {
            // An entry for a panel or the quick terminal opens there; one for the tab row opens here, named by its label.
            if (e.place === 'tab') void w.actions.open(entryLaunch(e), e.launch.kind === 'shell' ? {} : { title: e.label })
            else openEntryByKey(w, e.id, model.settings?.newTabMenu ?? [])
          }}
          onLaunch={(launch, title) => void w.actions.open(launch, { title })}
          onCommand={() => ask({ kind: 'command' })}
          onPage={() => void w.actions.openPage()}
        />
      )}
      {overflow ? (
        <button type="button" className="alltabs" aria-label={`All ${all} tabs`} title="All tabs" onClick={() => ask({ kind: 'find' })}>
          {all}
          <Icon name="chev" />
        </button>
      ) : null}
    </div>
  )
}
