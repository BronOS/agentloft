// What a view's pane adds to the notes on its item: the item's own text, asked of the daemon at each send.

import type { ProjectId, ViewInfo, ViewNotes } from '@agentloft/sdk/protocol.gen.ts'
import { why } from '../../context.ts'
import type { Item, SubjectPane } from '../../notes/subject.ts'
import type { Session } from '../../session/session.ts'
import { newMark } from './compose.ts'
import { inOverlay } from '../ViewHost.tsx'
import { itemSubject } from './subject.ts'

/** `close`: it goes out of its overlay once it is sent; `shown`: it is still on show there. */
export function itemPane(session: Session, v: ViewInfo, notes: ViewNotes, project: ProjectId, close: (shown: boolean) => void): SubjectPane {
  const { placement, sendTo } = v
  /** As it is at that moment: a send takes a while, and the person may move the view meanwhile. */
  const now = () => session.getView().model
  return {
    project,
    from: sendTo && 'terminal' in sendTo ? sendTo.terminal : undefined,
    newTab: sendTo && 'newTab' in sendTo ? sendTo.newTab : undefined,
    item: {
      by: v.pluginName,
      get: async (): Promise<Item | { no: string }> => {
        try {
          const { text, cut } = await session.call('agents.itemText', { placement })
          const title = now()?.views[placement]?.title ?? v.title
          return { title, text, cut, mark: newMark(text, title, v.pluginName, notes.kind) }
        } catch (e) {
          return { no: `${v.pluginName} gave no text of ${itemSubject(v, notes).name}: ${why(e)}.` }
        }
      },
    },
    on: { placement },
    before: async () => null,
    after: (shown) => {
      // A tab stays: the person goes back to it.
      const layout = now()?.layouts[project]?.layout
      if (layout && inOverlay(layout, placement)) close(shown)
    },
  }
}
