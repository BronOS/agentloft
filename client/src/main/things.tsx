// A thing in a panel (a terminal, a plugin's view, a page, a room or a file) as its panel's strip and its own header show it:
// its name, its mark, what it says of itself, and its menu.

import type { TabInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { pageName } from '../browser/names.ts'
import { fileName } from '../files/names.ts'
import { useWin, type Win } from '../context.ts'
import { PluginMenuItems } from '../plugins/ActionButtons.tsx'
import { roomName } from '../rooms/names.ts'
import { focus } from '../terminal/focus.ts'
import type { IconName } from '../ui/icons.ts'
import { AgentMark, Icon } from '../ui/kit.tsx'
import { MenuItem } from '../ui/menu.tsx'
import type { Actions } from './actions.ts'
import { drawn, itemOfKey, leafOfKey, sideOf, SIDES } from './shown.ts'
import { DOCK_ICON } from './TabMenu.tsx'
import { needsYou, tabStatus, viewName } from './tabs.ts'

export interface Thing {
  key: string
  name: string
  tab?: TabInfo | undefined
  icon: IconName
  /** Its state: an agent's, how a program ended, a view's backend that is not up. */
  status: ReturnType<typeof tabStatus>
  /** What a view says is new in it, or a room's unread messages. */
  count: string | null
  /** The state in words, for its button: "needs you", "2 unread". */
  words: string[]
}

const BACKEND = { restarting: { st: 'busy', label: 'its backend is restarting' }, stopped: { st: 'exited', label: 'its backend stopped' } } as const

export function thingOf(w: Pick<Win, 'tabs' | 'views' | 'pages' | 'rooms' | 'files'>, key: string): Thing {
  const leaf = leafOfKey(key)
  if (typeof leaf === 'number') {
    const tab = w.tabs.get(leaf)
    const status = tab ? tabStatus(tab) : null
    return { key, name: tab?.title ?? `Terminal ${leaf}`, tab, icon: tab?.kind === 'command' ? 'bolt' : 'term', status, count: null, words: tab && needsYou(tab) ? ['needs you'] : status ? [status.label] : [] }
  }
  if ('view' in leaf) {
    const v = w.views.get(leaf.view)
    const status = v && v.backend !== 'up' ? (BACKEND[v.backend as keyof typeof BACKEND] ?? null) : null
    return { key, name: viewName(v, leaf.view), icon: v?.pluginIcon ?? 'puzzle', status, count: v?.badge ?? null, words: [...(status ? [status.label] : []), ...(v?.badge ? [`${v.badge} new`] : [])] }
  }
  if ('page' in leaf) return { key, name: pageName(w.pages.get(leaf.page), leaf.page), icon: 'browser', status: null, count: null, words: [] }
  if ('file' in leaf) return { key, name: fileName(w.files.get(leaf.file)), icon: 'file', status: null, count: null, words: [] }
  const r = w.rooms.get(leaf.room)
  const unread = r?.members.reduce((n, m) => n + m.unread, 0) ?? 0
  return { key, name: roomName(r), icon: 'room', status: null, count: unread ? String(unread) : null, words: unread ? [`${unread} unread`] : [] }
}

/** Its picture: an agent's mark, else its icon. */
export function ThingMark({ thing }: { thing: Thing }): ReactNode {
  return thing.tab?.agent ? <AgentMark glyph={thing.tab.agent.mark} /> : <Icon name={thing.icon} />
}

/** Closes a thing as its own ✕ does: a program's or a room's asks first where that asks. */
export function closeThing(actions: Actions, key: string): void {
  const leaf = leafOfKey(key)
  if (typeof leaf === 'number') actions.close([leaf])
  else if ('view' in leaf) actions.closeView(leaf.view)
  else if ('page' in leaf) actions.closePage(leaf.page)
  else if ('room' in leaf) actions.closeRoom(leaf.room)
  else actions.closeFile(leaf.file)
}

/** Moves a thing in front of `before` (null: last) in a panel. */
export type MoveThing = (key: string, to: Zone, before: string | null) => void

/** One place along its strip; null at its end. */
export function step(keys: readonly string[], key: string, by: -1 | 1): { before: string | null } | null {
  const at = keys.indexOf(key)
  if (at < 0 || at + by < 0 || at + by >= keys.length) return null
  return { before: (by < 0 ? keys[at - 1] : keys[at + 2]) ?? null }
}

/** Where a thing may go from its panel, and how it shows there. `end`: with its last part, what ends it; a room's header
 * has its own. */
export function ThingItems({ thing, move, end = true }: { thing: Thing; move: MoveThing; end?: boolean }): ReactNode {
  const { panels, panelStore, views, rooms, actions, ask } = useWin()
  const { key } = thing
  const side = sideOf(panels.sides, key)
  if (!side || !panelStore) return null
  const { keys } = panels.sides[side]
  const along = (by: -1 | 1) => step(keys, key, by)
  const go = (by: -1 | 1) => {
    const to = along(by)
    if (to) move(key, side, to.before)
  }
  const shown = drawn(panels.sides[side])
  const leaf = leafOfKey(key)
  const id = typeof leaf === 'number' ? null : leaf
  const hosts = id && 'view' in id ? (views.get(id.view)?.hosts ?? []) : null
  const toTab = () => (!id || 'view' in id ? actions.move(itemOfKey(key), { kind: 'tab' }) : 'page' in id ? actions.placePage(id.page, 'tab') : 'file' in id ? actions.placeFile(id.file, 'tab') : actions.showRoom(id.room, 'tab'))
  /** A person's own act: a terminal shown gets the keys. */
  const show = (how: () => void) => {
    how()
    if (typeof leaf === 'number') focus.take(leaf)
  }
  const [back, on] = side === 'bottom' || panels.phone ? ['left', 'right'] : ['up', 'down']
  return (
    <>
      <MenuItem onSelect={() => show(() => panelStore.only(key))}>
        <Icon name="fit" />
        <span className="al-lbl">Show only this here</span>
      </MenuItem>
      {side === 'bottom' && !panels.phone && shown.length && !shown.includes(key) ? (
        <MenuItem onSelect={() => show(() => panelStore.show(key, true))}>
          <Icon name="split" />
          <span className="al-lbl">Show beside the others</span>
        </MenuItem>
      ) : null}
      <hr />
      <MenuItem className={`to-${back}`} disabled={!along(-1)} onSelect={() => go(-1)}>
        <Icon name="back" />
        <span className="al-lbl">Move {back} on the strip</span>
      </MenuItem>
      <MenuItem className={`to-${on}`} disabled={!along(1)} onSelect={() => go(1)}>
        <Icon name="back" />
        <span className="al-lbl">Move {on} on the strip</span>
      </MenuItem>
      {SIDES.filter((s) => s !== side && (hosts === null || hosts.includes('zone'))).map((s) => (
        <MenuItem key={s} onSelect={() => move(key, s, null)}>
          <Icon name={DOCK_ICON[s]} />
          <span className="al-lbl">Move to the {s} panel</span>
        </MenuItem>
      ))}
      {hosts === null || hosts.includes('tab') ? (
        <MenuItem onSelect={() => void toTab()}>
          <Icon name="window" />
          <span className="al-lbl">Move to a tab</span>
        </MenuItem>
      ) : null}
      {id && !('view' in id) ? (
        <MenuItem onSelect={() => void ('page' in id ? actions.placePage(id.page, 'overlay') : 'file' in id ? actions.placeFile(id.file, 'overlay') : actions.showRoom(id.room, 'overlay'))}>
          <Icon name="stack" />
          <span className="al-lbl">Move to an overlay</span>
        </MenuItem>
      ) : null}
      {typeof leaf === 'number' ? <PluginMenuItems place="tabMenu" target={{ terminal: leaf }} /> : 'view' in leaf ? <PluginMenuItems place="tabMenu" target={{ view: leaf.view }} /> : null}
      {!end ? null : id && 'room' in id ? (
        <>
          <hr />
          <MenuItem onSelect={() => actions.hideRoom(id.room)}>
            <Icon name="close" />
            <span className="al-lbl">Hide the room (its agents go on)</span>
          </MenuItem>
          {rooms.get(id.room)?.ended ? null : (
            <MenuItem danger onSelect={() => ask({ kind: 'endRoom', room: id.room })}>
              <Icon name="power" />
              <span className="al-lbl">End this room…</span>
            </MenuItem>
          )}
        </>
      ) : (
        <>
          <hr />
          <MenuItem danger onSelect={() => closeThing(actions, key)}>
            <Icon name="close" />
            <span className="al-lbl">Close</span>
          </MenuItem>
        </>
      )}
    </>
  )
}
