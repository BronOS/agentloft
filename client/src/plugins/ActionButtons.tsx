// A plugin's buttons in core's places: the hover corner of a terminal, a tab's menu, the tab switcher's row. Each
// group is named "From <plugin>"; each button carries `data-action` (`<plugin>/<action>`). Guests get none.

import type { ActionPlace, ActionTarget } from '@agentloft/sdk/protocol.gen.ts'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, useWin, why } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { ContextMenu, MenuItem, type MenuAt } from '../ui/menu.tsx'
import { useAgents } from '../main/agents.ts'
import { actionHook, actionsAt, byPlugin, pressParams, type Shown } from './actions.ts'
import { acts } from './gesture.ts'
import './plugins.css'

/** The actions a place shows for a target in this window; none for a guest. */
export function usePluginActions(place: ActionPlace, target: ActionTarget | null): Shown[] {
  const { model } = useApp()
  const { guest, project, tabs } = useWin()
  const agents = useAgents()
  const replies = (terminal: number) => {
    const kind = tabs.get(terminal)?.agent?.agent
    return kind !== undefined && !!agents?.some((a) => a.id === kind && a.replies)
  }
  return guest || !target ? [] : actionsAt(model.actions, model.plugins, place, target, project?.id ?? null, replies)
}

/** Presses an action in this window's project; a refusal is a notice. */
export function usePress(): (s: Shown) => void {
  const { session } = useApp()
  const { project, notice } = useWin()
  return (s) => {
    if (!project) return
    acts.own()
    session.call('action.press', pressParams(project.id, s)).catch((e: unknown) => notice(`${s.pluginName}: ${why(e)}`, { error: true }))
  }
}

function Inner({ s }: { s: Shown }): ReactNode {
  return (
    <>
      {s.icon ? <Icon name={s.icon} /> : null}
      <span className="al-lbl">{s.label}</span>
      {s.badge ? <span className="al-badge al-quiet">{s.badge}</span> : null}
    </>
  )
}

function common(s: Shown) {
  return {
    'data-action': actionHook(s),
    disabled: s.disabled,
    'aria-busy': s.busy || undefined,
    'aria-pressed': s.pressed,
    title: `${s.label} · added by ${s.pluginName}`,
  }
}

/** The buttons a terminal shows while the pointer is over it (⌘. lists the same): icons alone, their names in the
 * tooltip. A key typed in the terminal hides them until the pointer moves. */
export function HoverButtons({ terminal, title }: { terminal: number; title: string }): ReactNode {
  const shown = usePluginActions('terminalHover', { terminal })
  const press = usePress()
  const bar = useRef<HTMLDivElement>(null)
  const [typing, setTyping] = useState(false)
  const any = shown.length > 0
  useEffect(() => {
    const pane = bar.current?.closest<HTMLElement>('.cpane')
    if (!any || !pane) return
    const typed = (e: KeyboardEvent) => {
      if (!bar.current?.contains(e.target as Node)) setTyping(true)
    }
    const moved = () => setTyping(false)
    pane.addEventListener('keydown', typed, { capture: true })
    pane.addEventListener('pointermove', moved)
    return () => {
      pane.removeEventListener('keydown', typed, { capture: true })
      pane.removeEventListener('pointermove', moved)
    }
  }, [any])
  if (!any) return null
  return (
    <div className="pbtns" ref={bar} data-typing={typing || undefined} role="toolbar" aria-label={`Terminal actions for ${title}`}>
      {shown.map((s) => (
        <button key={actionHook(s)} type="button" className="pbtn" data-icon={s.icon ? '' : undefined} aria-label={s.label} {...common(s)} onClick={() => press(s)}>
          {s.icon ? (
            <>
              <Icon name={s.icon} />
              {s.badge ? <span className="al-badge al-quiet">{s.badge}</span> : null}
            </>
          ) : (
            <Inner s={s} />
          )}
        </button>
      ))}
    </div>
  )
}

/** A menu's plugin items, each plugin under its own "From <plugin>" caption, after a rule. */
export function PluginMenuItems({ place, target }: { place: ActionPlace; target: ActionTarget }): ReactNode {
  const shown = usePluginActions(place, target)
  const press = usePress()
  return byPlugin(shown).map((g) => (
    <Fragment key={g.plugin}>
      <hr />
      <div className="al-menu-cap">{`From ${g.pluginName}`}</div>
      {g.actions.map((s) => (
        <MenuItem
          key={actionHook(s)}
          {...common(s)}
          {...(s.pressed === undefined ? {} : { role: 'menuitemcheckbox', 'aria-pressed': undefined, 'aria-checked': s.pressed })}
          onSelect={() => press(s)}
        >
          <Inner s={s} />
        </MenuItem>
      ))}
    </Fragment>
  ))
}

/** Small buttons in groups named "From <plugin>" (a frame's header, a toolbar, the switcher's row). `icons`: one that
 * has an icon is the icon alone, its name in the tooltip, as in a panel, where there is no room for words. */
export function ActionGroups({ place, target, onPress, icons = false }: { place: ActionPlace; target: ActionTarget; onPress?: () => void; icons?: boolean }): ReactNode {
  const shown = usePluginActions(place, target)
  const press = usePress()
  return byPlugin(shown).map((g) => (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a group of buttons in a row; a fieldset is a form's
    <span key={g.plugin} className="pgrp" role="group" aria-label={`From ${g.pluginName}`}>
      {g.actions.map((s) => (
        <button
          key={actionHook(s)}
          type="button"
          className={icons && s.icon ? 'al-ghost al-icon al-small' : 'ob al-small'}
          aria-label={icons && s.icon ? (s.badge ? `${s.label}, ${s.badge}` : s.label) : undefined}
          {...common(s)}
          onClick={(e) => {
            e.stopPropagation()
            press(s)
            onPress?.()
          }}
        >
          {icons && s.icon ? (
            <>
              <Icon name={s.icon} />
              {s.badge ? <span className="al-badge al-quiet">{s.badge}</span> : null}
            </>
          ) : (
            <Inner s={s} />
          )}
        </button>
      ))}
    </span>
  ))
}

/** Where the buttons menu opens: the terminal's top-right corner, where its hover buttons are. */
function cornerOf(terminal: number): MenuAt {
  const el = document.querySelector<HTMLElement>(`[data-terminal="${terminal}"]`) ?? document.querySelector<HTMLElement>('.centre')
  const r = el?.getBoundingClientRect()
  return { x: r ? Math.max(8, r.right - 260) : 8, y: r ? Math.max(8, r.top + 8) : 8, back: el?.querySelector<HTMLElement>('textarea') ?? null }
}

/** ⌘.: the terminal's hover buttons as a menu, so the keyboard reaches what the pointer finds in the corner. */
export function PluginButtonsMenu({ terminal, title, onClose }: { terminal: number | null; title: string; onClose: () => void }): ReactNode {
  const shown = usePluginActions('terminalHover', terminal === null ? null : { terminal })
  const press = usePress()
  return (
    <ContextMenu at={terminal === null ? null : cornerOf(terminal)} label={`Plugin buttons on ${title}`} onClose={onClose}>
      <div className="al-menu-cap">{`Buttons on ${title}`}</div>
      {shown.length === 0 ? (
        <MenuItem disabled onSelect={() => {}}>
          <span className="al-lbl">No plugin adds a button to this terminal</span>
        </MenuItem>
      ) : (
        shown.map((s) => (
          <MenuItem key={actionHook(s)} {...common(s)} onSelect={() => press(s)}>
            <Inner s={s} />
            <span className="al-hint">{s.pluginName}</span>
          </MenuItem>
        ))
      )}
    </ContextMenu>
  )
}
