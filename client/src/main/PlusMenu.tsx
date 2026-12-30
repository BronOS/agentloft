// The + menu: everything a person can open, from the tab row's + and from the bottom panel's.

import { chord, conflicts, keyOf, show } from '@agentloft/sdk/keymap.ts'
import type { Launch, MenuEntry, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useState, type ReactElement } from 'react'
import { AgentEntryRow } from '../agents/AgentEntryRow.tsx'
import { unlisted } from '../agents/menuAgents.ts'
import { readiness } from '../agents/readiness.ts'
import { useAgentStart } from '../agents/useAgentStart.tsx'
import { useApp, why } from '../context.ts'
import { where } from '../keys.ts'
import { navigate } from '../router.ts'
import { newId } from '../ui/id.ts'
import { Icon, KindMark } from '../ui/kit.tsx'
import { lazyDialog } from '../ui/lazyDialog.tsx'
import { Menu, MenuItem, type TriggerProps } from '../ui/menu.tsx'
import { toast } from '../ui/toast.tsx'
import { agentGlyph, useAgents } from './agents.ts'
import { entriesFor, launchHint, PAGE_WORDS, PLACE_WORDS } from './entries.ts'

const StartDialog = lazyDialog(() => import('../agents/StartDialog.tsx').then((m) => m.StartDialog))

/** The key that opens an entry here: its own when it works, else ⌘T's for the default entry. */
function entryKeyHere(e: MenuEntry, isDefault: boolean): string | null {
  const w = where()
  if (e.shortcut && chord(e.shortcut, w.preset)) {
    const lost = conflicts(e.shortcut, w, e.id).some((c) => c.on === 'here' && (c.what.kind === 'core' || c.what.kind === 'never'))
    if (!lost) return show(e.shortcut, w)
  }
  return isDefault ? keyOf('newTab', w) : null
}

/** + : the New tab menu, agents first. Each row says where it opens and its key; Command… asks for a command line.
 * `side`: a panel's own +, whose rows all open there. */
export function PlusMenu({
  project,
  label = 'New tab',
  side,
  trigger,
  onOpen,
  onLaunch,
  onCommand,
  onPage,
}: {
  project: ProjectInfo
  label?: string
  side?: 'bottom'
  trigger: (props: TriggerProps) => ReactElement
  onOpen: (entry: MenuEntry) => void
  /** Opens one agent in a tab of its own, from Agent and model…. */
  onLaunch: (launch: Launch, title: string) => void
  onCommand: () => void
  onPage: () => void
}) {
  const { model, session } = useApp()
  const agents = useAgents()
  const entries = entriesFor(model.settings?.newTabMenu ?? [], project.id)
  const unlistedAgents = unlisted(model.settings?.newTabMenu ?? [], agents, model.plugins, project.id, model.settings?.newTabDismissed)
  /** An agent with no entry yet: used once, it gets its own entry at the end of the menu, and its New chip goes. */
  const startNew = (e: MenuEntry) => {
    const menu = model.settings?.newTabMenu
    if (menu) {
      const kept = { ...e, id: newId() }
      void session.call('settings.set', { key: 'newTabMenu', value: [...menu, kept] }).catch((err: unknown) => toast(`Not added to the New tab menu: ${why(err)}`, { error: true }))
    }
    onOpen(e)
  }
  const defaultId = model.settings?.newTabDefault
  const start = useAgentStart(project)
  const [choosing, setChoosing] = useState(false)
  const placeWords = (e: MenuEntry) => (side ? null : PLACE_WORDS[e.place])
  const row = (e: MenuEntry) => {
    const key = side ? null : entryKeyHere(e, e.id === defaultId)
    if (e.launch.kind === 'agent') {
      const launch = e.launch
      const info = agents?.find((a) => a.id === launch.agent)
      // Until the daemon's list arrives, a row starts as it is: the daemon refuses what cannot start.
      const on = info ? (model.plugins?.find((p) => p.id === info.plugin)?.on.includes(project.id) ?? true) : true
      const ready = agents ? readiness(info, on) : readiness({ state: 'checking' }, true)
      return (
        <AgentEntryRow
          key={e.id}
          glyph={agentGlyph(launch, agents)}
          label={e.label}
          hint={placeWords(e) ?? launchHint(launch, agents, e.label)}
          keyText={key}
          ready={ready}
          onSelect={() => start.choose(info, ready, () => onOpen(e))}
        />
      )
    }
    return (
      <MenuItem key={e.id} onSelect={() => onOpen(e)}>
        <KindMark kind={e.launch.kind} />
        <span className="al-lbl">{e.label}</span>
        <span className="al-hint">{placeWords(e) ?? launchHint(e.launch, agents)}</span>
        {key ? <span className="al-key">{key}</span> : null}
      </MenuItem>
    )
  }
  const forAgents = entries.filter((e) => e.launch.kind === 'agent')
  const forTerminal = entries.filter((e) => e.launch.kind !== 'agent')
  return (
    <>
    <Menu label={label} where={side ? 'up' : 'down'} trigger={trigger}>
      {forAgents.length || unlistedAgents.length ? <div className="al-menu-cap">Agents</div> : null}
      {forAgents.map(row)}
      {unlistedAgents.map((e) => {
        const launch = e.launch as Extract<Launch, { kind: 'agent' }>
        const info = agents?.find((a) => a.id === launch.agent)
        const ready = { ...readiness(info, true), fresh: true }
        return (
          <AgentEntryRow
            key={e.id}
            glyph={agentGlyph(launch, agents)}
            label={e.label}
            hint={launchHint(launch, agents, e.label)}
            keyText={null}
            ready={ready}
            onSelect={() => start.choose(info, ready, () => startNew(e))}
          />
        )
      })}
      {agents?.length ? (
        <MenuItem onSelect={() => setChoosing(true)}>
          <span className="al-am more" aria-hidden="true">
            …
          </span>
          <span className="al-lbl">Agent and model…</span>
        </MenuItem>
      ) : null}
      <div className="al-menu-cap">Terminal</div>
      {forTerminal.map(row)}
      <MenuItem onSelect={onCommand}>
        <Icon name="term" />
        <span className="al-lbl">Command…</span>
      </MenuItem>
      <div className="al-menu-cap">Page</div>
      <MenuItem onSelect={onPage}>
        <Icon name="browser" />
        <span className="al-lbl">Browser</span>
        {side ? null : <span className="al-hint">{PAGE_WORDS[model.settings?.browserPlace ?? 'panel']}</span>}
      </MenuItem>
      <hr />
      <MenuItem onSelect={() => navigate({ page: 'settings', section: 'new-tab' })}>
        <Icon name="pen" />
        <span className="al-lbl">Edit this menu…</span>
      </MenuItem>
    </Menu>
    {start.node}
    {choosing ? (
      <Suspense fallback={null}>
        <StartDialog
          project={project}
          onClose={() => setChoosing(false)}
          onStart={(launch, info) => {
            const on = model.plugins?.find((p) => p.id === info.plugin)?.on.includes(project.id) ?? true
            start.choose(info, readiness(info, on), () => onLaunch(launch, info.label))
          }}
        />
      </Suspense>
    ) : null}
    </>
  )
}
