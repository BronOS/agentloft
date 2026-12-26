// Settings › Files (docs/ux/screens/files.html): what opens which kind of file, in every project. The latest rule wins, so
// there is no list to order by hand: what is chosen here is the latest, and taking the choice back brings the one before
// it again. The daemon keeps the rules and says of each kind what opens it now, why, and what is under it.

import type { FileOpener, FilePlace, FileType, FileTypes, NamedOpener, PluginInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { fileCommand, kindWords, openerKey, openerName } from '../files/openers.ts'
import { openInSystem } from '../files/system.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Icon, Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { Group, Head } from './parts.tsx'
import './files.css'

const SYSTEM: NamedOpener = { opener: { kind: 'system' }, title: 'System app' }
const ANY = '*'
/** What core does with a file no opener takes: its text to read, else its name and size. */
const PLAIN = 'agentloft, read only'
/** The last line of each list: a command that is not in it yet. */
const COMMAND = '+'

const capital = (words: string) => words.replace(/^[a-z]/, (c) => c.toUpperCase())
/** ".sh files open", "Every other file opens". */
const opens = (kind: string) => `${capital(kindWords(kind))} ${kind === ANY ? 'opens' : 'open'}`

/** The person's choice, while something else has to open it: that is only its stand-in. */
const passedOver = ({ now, choice }: FileType): NamedOpener | null => (choice && (!now || openerKey(choice.opener) !== openerKey(now.opener)) ? choice : null)

/** Why this opens it, and what would without it. */
function reason(t: FileType, others: FileType, system: boolean, plugins: readonly PluginInfo[]): string {
  const { now, by } = t
  const waits = passedOver(t)
  if (waits) return `Your choice, ${openerName(waits)}, cannot be used now. Until it can, this opens it.`
  const below = t.below ? openerName(t.below) : null
  if (now?.opener.kind === 'system' && !system) return `Your choice, in the desktop app on agentloft’s computer. Elsewhere, as in this window: ${below ?? PLAIN}`
  if (by === 'person') return `Your choice. Without it: ${below ?? PLAIN}`
  const id = now?.opener.kind === 'plugin' ? now.opener.plugin : null
  const plugin = plugins.find((p) => p.id === id)
  if (by === undefined || !now) return `As every other file: ${others.now ? openerName(others.now) : PLAIN}`
  if (plugin?.source.kind === 'bundled') return 'Comes with agentloft'
  return `Set when ${plugin?.name ?? id ?? openerName(now)} was ${by === 'update' ? 'updated' : 'installed'}${below ? `. Before it: ${below}` : ''}`
}

/** Every opener that can be chosen for a kind, each once. */
function choices(t: FileType, types: FileTypes): NamedOpener[] {
  const commands = [types.others, ...types.types].flatMap((x) => [x.now, x.choice, x.below]).filter((o) => o?.opener.kind === 'command')
  const all = [...t.openers, t.now, ...commands, ...(types.system && openInSystem ? [SYSTEM] : [])].filter((o) => o !== undefined)
  return [...new Map(all.map((o) => [openerKey(o.opener), o])).values()]
}

const failed = (e: unknown) => toast(`Not saved: ${why(e)}`, { error: true })

export default function Files(): ReactNode {
  const { session, model } = useApp()
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  const [types, setTypes] = useState<FileTypes | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ kind: string } | null>(null)
  const page = useRef<HTMLDivElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const { plugins } = model
  // The latest question's answer counts, whichever comes last.
  const asked = useRef(0)
  const ask = useCallback(
    (question: Promise<FileTypes>) => {
      const mine = ++asked.current
      return question.then((t) => {
        if (mine !== asked.current) return
        setTypes(t)
        setError(null)
      })
    },
    [],
  )
  // Another window, "Open with…" and a plugin that comes or goes change them too: read again then, and on coming back here.
  useEffect(() => {
    const read = () => void ask(session.call('files.types', {})).catch((e: unknown) => setError(why(e)))
    read()
    addEventListener('focus', read)
    return () => removeEventListener('focus', read)
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- asked again once it connects, and once a plugin changed
  }, [session, ask, live, plugins])

  const choose = (kind: string, opener: FileOpener, place: FilePlace) => ask(session.call('files.setType', { kind, choice: { opener, place } }))
  // A kind is compared without case: the row spells it as the plugin that names it does.
  const row = (kind: string) =>
    [...(page.current?.querySelectorAll<HTMLElement>('[data-kind]') ?? [])].find((r) => r.dataset.kind!.toLowerCase() === kind.toLowerCase())?.querySelector('select')
  const back = (t: FileType) => {
    ask(session.call('files.setType', { kind: t.kind })).then(() => {
      const under = t.by === 'person' ? t.below : t.now
      toast(under ? `${opens(t.kind)} with ${openerName(under)} again` : `${opens(t.kind)} in agentloft again, read only`)
      // The button is gone, and so may be the row.
      requestAnimationFrame(() => (row(t.kind) ?? add.current)?.focus())
    }, failed)
  }

  const rowOf = (t: FileType, all: FileTypes) => {
    const others = t.kind === ANY
    const label = others ? 'Every other file' : t.kind
    // For a kind that has openers of its own, one for every text file shows it only as text.
    const general = new Set(all.others.openers.map((o) => openerKey(o.opener)))
    const own = !others && t.openers.some((o) => !general.has(openerKey(o.opener)))
    const now = t.now ? openerKey(t.now.opener) : ''
    const list = choices(t, all)
    return (
      <div className="al-set-row" key={t.kind} data-kind={t.kind}>
        <div className="al-set-text">
          <span className={others ? 'al-set-label' : 'ext'}>{label}</span>
          <small>{others && !t.choice ? 'A type that is not in the list below' : reason(t, all.others, all.system, plugins ?? [])}</small>
        </div>
        <div className="al-set-control">
          <select
            className="with"
            aria-label={`${label} opens with`}
            value={now}
            onChange={(e) => {
              if (e.target.value === COMMAND) return setAdding({ kind: t.kind })
              const o = list.find((x) => openerKey(x.opener) === e.target.value)
              if (o) choose(t.kind, o.opener, t.place).catch(failed)
            }}
          >
            {t.now ? null : (
              <option value="" disabled>
                {PLAIN}
              </option>
            )}
            {list.map((o) => (
              <option key={openerKey(o.opener)} value={openerKey(o.opener)}>
                {openerName(o)}
                {own && general.has(openerKey(o.opener)) ? ' (as text)' : ''}
              </option>
            ))}
            <option value={COMMAND}>A command…</option>
          </select>
          {t.now && t.now.opener.kind !== 'system' ? (
            // A place is part of a choice: set for the stand-in, it would put that in the choice's stead.
            <select className="where" aria-label={`${label} opens where`} value={t.place} disabled={passedOver(t) !== null} onChange={(e) => choose(t.kind, t.now!.opener, e.target.value as FilePlace).catch(failed)}>
              <option value="tab">In a tab</option>
              <option value="overlay">In an overlay</option>
            </select>
          ) : (
            <span className="where" />
          )}
          {t.choice ? (
            <button type="button" className="al-ghost al-icon al-small" aria-label={`Remove your choice for ${others ? 'every other file' : t.kind}`} title="Remove your choice" onClick={() => back(t)}>
              <Icon name="close" />
            </button>
          ) : (
            <span className="none" />
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="files-set" ref={page}>
      <Head title="Files" sub="What opens a file, wherever you click it: the tree, a path in a terminal, or another plugin." />
      {error ? (
        <Notice tone="error" title="agentloft could not read what opens files">
          {error}
        </Notice>
      ) : null}
      {types ? (
        <>
          <section className="al-set-group" aria-label="Every other file">
            <div className="al-set-card">{rowOf(types.others, types)}</div>
          </section>
          <Group
            title="File types"
            desc="The latest wins: a plugin you install takes its types, and what you choose after that wins again."
            action={
              <button type="button" ref={add} onClick={() => setAdding({ kind: '' })}>
                <Icon name="plus" />
                Add a type
              </button>
            }
          >
            {types.types.length ? types.types.map((t) => rowOf(t, types)) : <p className="empty">No type has an opener of its own. Every file opens as the line above says.</p>}
          </Group>
        </>
      ) : null}
      {adding ? (
        <AddType
          given={adding.kind}
          onClose={() => setAdding(null)}
          onAdd={async (kind, opener, place) => {
            await choose(kind, opener, place)
            setAdding(null)
            requestAnimationFrame(() => row(kind)?.focus())
          }}
        />
      ) : null}
    </div>
  )
}

/** What the person typed as a kind: "sh", ".sh" and "*.sh" are the ending; a name with a dot inside or a capital, as
 * package.json and Makefile, is a file's whole name. Empty while it is none. */
export function kindOf(typed: string): string {
  const t = typed.trim().replace(/^\*(?=\.)/, '')
  if (t.replaceAll('.', '') === '') return ''
  return t.startsWith('.') || /[.A-Z]/.test(t) ? t : `.${t}`
}

function AddType({ given, onClose, onAdd }: { given: string; onClose: () => void; onAdd: (kind: string, opener: FileOpener, place: FilePlace) => Promise<void> }): ReactNode {
  const id = useId()
  const [type, setType] = useState('')
  const [line, setLine] = useState('')
  const [place, setPlace] = useState<FilePlace>('overlay')
  const [wrong, setWrong] = useState<{ at: 'type' | 'command' | 'both'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const typeAt = useRef<HTMLInputElement>(null)
  const commandAt = useRef<HTMLInputElement>(null)
  const kind = given || kindOf(type)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!kind) {
      setWrong({ at: 'type', text: 'Which type? For example .sh' })
      return typeAt.current?.focus()
    }
    const split = fileCommand(line)
    if (!split.ok) {
      setWrong({ at: 'command', text: split.error })
      return commandAt.current?.focus()
    }
    setBusy(true)
    try {
      await onAdd(kind, { kind: 'command', argv: split.argv }, place)
    } catch (x) {
      setWrong({ at: 'both', text: why(x) })
      setBusy(false)
    }
  }
  const error = (at: 'type' | 'command') =>
    wrong?.at === at ? (
      <span className="al-error" id={`${id}-${at}`} role="alert">
        {wrong.text}
      </span>
    ) : null
  return (
    <Dialog
      open
      onClose={onClose}
      title={given === ANY ? 'Open every other file with a command' : given ? `Open ${given} with a command` : 'Add a file type'}
      width={420}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={`${id}-f`} className="al-primary" disabled={busy}>
            Add
          </button>
        </>
      }
    >
      <form id={`${id}-f`} className="addtype" noValidate onSubmit={(e) => void submit(e)}>
        {given ? null : (
          <div className="al-field">
            <label htmlFor={`${id}-t`}>File type</label>
            <input
              id={`${id}-t`}
              ref={typeAt}
              data-autofocus
              value={type}
              placeholder=".sh"
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              aria-invalid={wrong?.at === 'type'}
              aria-describedby={wrong?.at === 'type' ? `${id}-type` : `${id}-th`}
              onChange={(e) => {
                setType(e.target.value)
                setWrong(null)
              }}
            />
            {error('type') ?? (
              <span className="al-help" id={`${id}-th`}>
                {kind ? `For ${kindWords(kind)}.` : 'An ending, or a file’s whole name, such as Makefile.'}
              </span>
            )}
          </div>
        )}
        <div className="al-field">
          <label htmlFor={`${id}-c`}>Command</label>
          <input
            id={`${id}-c`}
            ref={commandAt}
            data-autofocus={given ? true : undefined}
            className="mono"
            value={line}
            placeholder="nvim {file}"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            aria-invalid={wrong?.at === 'command'}
            aria-describedby={`${id}-ch${wrong?.at === 'command' ? ` ${id}-command` : ''}`}
            onChange={(e) => {
              setLine(e.target.value)
              setWrong(null)
            }}
          />
          {error('command')}
          <span className="al-help" id={`${id}-ch`}>
            It runs in a terminal, in the project folder. {'{file}'} becomes the path.{given === ANY ? ' Only text files: a picture is not opened in a terminal.' : ''}
          </span>
        </div>
        <div className="al-field">
          <label htmlFor={`${id}-w`}>Opens</label>
          <select id={`${id}-w`} value={place} onChange={(e) => setPlace(e.target.value as FilePlace)}>
            <option value="overlay">In an overlay</option>
            <option value="tab">In a tab</option>
          </select>
        </div>
        {wrong?.at === 'both' ? (
          <Notice tone="error" title="Not saved">
            {wrong.text}
          </Notice>
        ) : null}
      </form>
    </Dialog>
  )
}
