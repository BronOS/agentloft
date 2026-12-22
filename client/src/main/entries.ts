// The New tab menu's entries as the window shows them, and a project's colour: shared by the window and Settings.

import type { AgentInfo, EntryPlace, Launch, MenuEntry, PagePlace, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { CSSProperties } from 'react'
import { agentHint } from './agents.ts'
import { commandLine } from './argv.ts'

export function projectColour(p: ProjectInfo): CSSProperties {
  return { '--c': `var(--al-project-${p.color})` } as CSSProperties
}

/** The entries a project's New tab menu lists: those for every project, and its own. */
export function entriesFor(menu: readonly MenuEntry[], project: string): MenuEntry[] {
  return menu.filter((e) => e.scope === 'all' || e.scope.project === project)
}

/** What an entry starts, in a few words: its agent's model or name, the login shell, or its command line. An agent
 * entry says nothing that would only repeat its own name (`label`), as "Claude Code" under "Claude Code". */
export function launchHint(l: Launch, agents: readonly AgentInfo[] | null = null, label?: string): string {
  if (l.kind === 'agent') {
    const hint = agentHint(l, agents)
    return hint === label ? '' : hint
  }
  return l.kind === 'shell' ? 'login shell' : commandLine(l.argv)
}

/** Where a page of the Browser opens, in a menu row's words. */
export const PAGE_WORDS: Record<PagePlace, string> = { panel: 'right panel', tab: 'tab', overlay: 'overlay' }

/** Where an entry opens, in a menu row's words; a tab says nothing. */
export const PLACE_WORDS: Record<EntryPlace, string | null> = {
  tab: null,
  split: 'split',
  left: 'left panel',
  bottom: 'bottom panel',
  right: 'right panel',
  overlay: 'overlay',
}
