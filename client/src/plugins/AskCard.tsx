// What a plugin wants, with the person's one click for it (notices.tsx): who asks, for which site or file, and why agentloft asks.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ownOf, parts } from '../files/names.ts'
import { REVEAL, reveal as revealFile } from '../files/system.ts'
import { ArmedButton } from '../ui/armed.tsx'
import { exact } from '../ui/exact.ts'
import { Icon } from '../ui/kit.tsx'
import { linkShown } from './effects.ts'
import type { Asked } from './notices.tsx'

const ICONS = { open: 'external', follow: 'external', copy: 'info', show: 'eye', openFile: 'file', openFileWith: 'file', revealFile: 'file', downloadFile: 'download', showFileTypes: 'gear' } as const

/** The longest that is shown whole at once, in characters. */
const LONG = 400
const PART = 150
const cut = (part: string) => (part.length <= PART ? part : `${part.slice(0, PART / 2)}…${part.slice(-PART / 2)}`)

/** Where the yes leads. Of a long one what tells it from others, the site or the file's name and its folder, and all of it on a
 * press. */
function Where({ to, web }: { to: string; web: boolean }): ReactNode {
  const all = exact(to)
  if (all.length <= LONG) return <span className="url">{all}</span>
  const { dir, name } = parts(all)
  return (
    <>
      <span className="url">{web ? `${all.slice(0, LONG)}…` : `…/${cut(parts(dir.slice(0, -1)).name)}/${cut(name)}`}</span>
      <details>
        <summary>All of it</summary>
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long one scrolls by keyboard too */}
        <pre className="url" tabIndex={0} aria-label="All of it">
          {all}
        </pre>
      </details>
    </>
  )
}

function words(plugin: string, act: Asked): { title: ReactNode; text: ReactNode; yes: string } {
  if (act.kind === 'show') return { title: `${plugin} wants to show ${act.what}`, text: 'It asked without a click from you, so agentloft asks first.', yes: 'Show' }
  if (act.kind === 'showFileTypes') {
    return { title: `${plugin} wants to show Settings › Files`, text: 'It asked without a click from you, so agentloft asks first.', yes: 'Show' }
  }
  if (act.kind === 'openFile' || act.kind === 'openFileWith' || act.kind === 'revealFile' || act.kind === 'downloadFile') {
    // Where the file already is, a download shows it.
    const does = act.kind === 'revealFile' || (act.kind === 'downloadFile' && revealFile && !ownOf(act.path)) ? 'show a file’s place' : act.kind === 'downloadFile' ? 'download' : 'open a file'
    return {
      title: `${plugin} wants to ${does === 'download' ? 'give you a download' : does}`,
      text: (
        <>
          {'It asked without a click from you, so agentloft asks first. '}
          {ownOf(act.path) ? 'The file is one it keeps itself.' : <Where to={act.path} web={false} />}
        </>
      ),
      yes: act.kind === 'openFile' ? 'Open' : act.kind === 'openFileWith' ? 'Open with…' : does === 'download' ? 'Download' : REVEAL,
    }
  }
  if (act.kind === 'follow') {
    return {
      title: (
        <>
          {`${plugin} wants to open `}
          {act.web ? <span className="host">{linkShown(act.path)}</span> : 'a file'}
        </>
      ),
      text: (
        <>
          {'agentloft cannot tell whether you clicked this link, so it asks first. '}
          <Where to={act.path} web={act.web} />
        </>
      ),
      yes: 'Open',
    }
  }
  if (act.kind === 'open') {
    return {
      title: (
        <>
          {`${plugin} wants to open `}
          <span className="host">{linkShown(act.url)}</span>
        </>
      ),
      text: (
        <>
          {'It asked without a click from you, so agentloft asks first. '}
          <Where to={act.url} web />
        </>
      ),
      yes: 'Open',
    }
  }
  return { title: `${plugin} wants to copy something`, text: <span className="url">{act.text}</span>, yes: 'Copy' }
}

export interface AskCardProps {
  plugin: string
  act: Asked
  answer: (yes: boolean) => void
}

/** How often the card moved in the window. The stack it is in stands at the window's bottom, so it moves as a toast or another card
 * in it comes, goes, takes another place or changes its size, and with the window's size. The card looks where it is after each of
 * these, and at no other time. */
function useMoves() {
  const card = useRef<HTMLDivElement>(null)
  const [moves, setMoves] = useState(0)
  useEffect(() => {
    if (typeof ResizeObserver !== 'function') return
    const at = () => {
      const { left, top } = card.current!.getBoundingClientRect()
      return `${left} ${top}`
    }
    let was = at()
    const look = () => {
      const is = at()
      if (is !== was) setMoves((n) => n + 1)
      was = is
    }
    // The stack around the plugins' list and core's own toasts, not the list: a toast under the list moves it at its old size.
    const stack = card.current!.closest('.toast-stack') ?? card.current!
    const sizes = new ResizeObserver(look)
    sizes.observe(stack)
    sizes.observe(document.documentElement)
    // A card that takes another's place may leave the stack its size.
    const nodes = new MutationObserver(look)
    nodes.observe(stack, { subtree: true, childList: true, characterData: true })
    return () => {
      sizes.disconnect()
      nodes.disconnect()
    }
  }, [])
  return { card, moves }
}

/** Its yes takes no click in the first moment after it came, or came under the pointer: that one was meant for something else. */
export default function AskCard({ plugin, act, answer }: AskCardProps): ReactNode {
  const w = words(plugin, act)
  const { card, moves } = useMoves()
  return (
    <div className="al-toast pask" ref={card}>
      <Icon name={ICONS[act.kind]} />
      <div className="b">
        <b>{w.title}</b>
        <span>{w.text}</span>
      </div>
      <ArmedButton key={moves} className="al-small" onClick={() => answer(true)}>
        {w.yes}
      </ArmedButton>
      <button type="button" className="al-ghost al-small" onClick={() => answer(false)}>
        Not now
      </button>
    </div>
  )
}
