// What a plugin's view shows, as what notes are on (ADR 0065): one mail, one ticket.

import { ITEM_LINE, ITEM_NOTES_LINE, type ViewInfo, type ViewNotes } from '@agentloft/sdk/protocol.gen.ts'
import { count } from '../../notes/store.ts'
import type { Subject } from '../../notes/subject.ts'
import type { TextPassage } from '../pageFile.ts'
import { composeItem } from './compose.ts'

const isPassage = (x: unknown): x is TextPassage => {
  const p = x as Partial<TextPassage> | null
  return typeof p === 'object' && p !== null && typeof p.quote === 'string' && Number.isInteger(p.start) && Number.isInteger(p.end)
}

/** In a sentence: "Mail" is "mail", and "PR" stays. */
const inside = (word: string) => (/^\p{Lu}\p{Ll}/u.test(word) ? word[0]!.toLowerCase() + word.slice(1) : word)

export function itemSubject(v: Pick<ViewInfo, 'plugin' | 'pluginName'>, { key, kind: word }: ViewNotes): Subject<TextPassage> {
  const kind = inside(word)
  return {
    // Not a file's, whose key begins with its project's id.
    key: `view:${v.plugin}:${key}`,
    // Not its title: that is other people's words, and this stands in core's own.
    name: `the ${kind}`,
    kind,
    hints: { note: 'A question, or what to do about it…', whole: 'What you want to ask or say about it…' },
    fixed: true,
    isPlace: isPassage,
    order: (a, b) => a.start - b.start || a.end - b.end,
    at: () => '',
    compose: (notes, item) => item && { text: composeItem(kind, v.pluginName, item, notes), typed: count(notes) ? ITEM_NOTES_LINE : ITEM_LINE },
  }
}
