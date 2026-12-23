// A frame's header: one thin line above a program that is not a lone tab (a split's pane, a panel's, an overlay). Its
// status, its title, who set it when an agent did, the buttons its opener added, and agentloft's own ✕, which ends the
// program. Whatever an opener sets is drawn as text, its buttons in the plainest look, and ✕ keeps its place at the
// end, so a frame can never pass for one of agentloft's own dialogs.

import { RoomSign } from '../rooms/RoomSign.tsx'
import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { useWin } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { IsoChip } from '../agents/IsoMark.tsx'
import { TabMarks } from './TabMarks.tsx'

/** Who set the frame, when an agent did: the opener's agent ("claude"), else its tab's title; null otherwise. */
export function setBy(tab: TabInfo, tabs: ReadonlyMap<number, TabInfo>): string | null {
  const by = tab.frame?.by
  if (by?.kind !== 'agent') return null
  const opener = tabs.get(by.terminal)
  return opener?.agent?.label ?? opener?.title ?? 'an agent'
}

/** The buttons an opener put in a terminal's frame; each press goes back to it. A guest gets none. */
export function FrameButtons({ tab }: { tab: TabInfo }): ReactNode {
  const { actions, guest } = useWin()
  if (guest || !tab.frame?.buttons.length) return null
  // In a box that gives way first: however many and long the buttons, agentloft's own ✕ after them stays in sight.
  return (
    <span className="obs">
      {tab.frame.buttons.map((b) => (
        <button
          key={b.id}
          type="button"
          className="ob al-small"
          title={`Added by what opened ${tab.title}`}
          disabled={b.disabled ?? false}
          {...(b.pressed === undefined ? {} : { 'aria-pressed': b.pressed })}
          onClick={() => actions.press(tab.terminal, b.id)}
        >
          {b.icon ? <Icon name={b.icon} /> : null}
          {b.label}
        </button>
      ))}
    </span>
  )
}

/**
 * `note`: a word beside the title ("click to type"). `compact`: no status or kind mark, where room is short.
 * `children`: the program, drawn under the header.
 */
export function Frame(p: { tab: TabInfo; note?: string; compact?: boolean; children?: ReactNode }): ReactNode {
  const { tabs, actions, guest } = useWin()
  const { tab, note, compact = false, children } = p
  const by = setBy(tab, tabs)
  return (
    // The frame is a group named by its title: its header and the program under it.
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header and its program, not a form's fieldset
    <div className="frame" role="group" aria-label={tab.title}>
      <div className="fh">
        {compact ? null : <TabMarks tab={tab} />}
        {by ? <span className="meta">from {by} ·</span> : null}
        <span className="t">{tab.title}</span>
        {tab.agent?.model ? <span className="meta">{tab.agent.model}</span> : null}
        {note ? <span className="meta">{note}</span> : null}
        <IsoChip tab={tab} />
        <RoomSign terminal={tab.terminal} />
        <span className="sp" />
        <FrameButtons tab={tab} />
        {guest ? null : (
          <button
            type="button"
            className="fx"
            aria-label={`Close ${tab.title} (ends it)`}
            title="Close: ends the program"
            onClick={(e) => {
              e.stopPropagation()
              actions.close([tab.terminal])
            }}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
      {children}
    </div>
  )
}
