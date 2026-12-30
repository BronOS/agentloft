// Settings › Plugins › Discover: what the plugin index lists and is not installed. The index's words are only a
// listing: Install fetches the plugin and the approval reads its own manifest at that commit.

import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { navigate } from '../../router.ts'
import { Icon, Notice } from '../../ui/kit.tsx'
import { Head } from '../parts.tsx'
import { stageThen, useFlows, type FlowEnv } from './flows.tsx'
import { IndexDialog } from './IndexDialog.tsx'
import { PluginTabs, Updates } from './Installed.tsx'
import { PluginCard } from './Pictures.tsx'
import type { IndexEntry, PluginApi, PluginInfo } from './shapes.ts'
import './plugins.css'

type Index = Awaited<ReturnType<PluginApi['indexList']>>

/** The index as the daemon read it; `round` > 0 asks it to fetch again (after the address changed, or by Check now). When that
 * fails, the one that was there stays, with the error. `busy` until the answer to this round is here. */
function useIndex(api: PluginApi, round = 0): { index: Index | null; error: string | null; busy: boolean } {
  const [index, setIndex] = useState<Index | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(-1)
  useEffect(() => {
    let gone = false
    const read = round > 0 ? api.indexList(true) : api.indexList()
    read.then(
      (i) => {
        if (gone) return
        setIndex(i)
        setError(null)
        setDone(round)
      },
      (e: unknown) => {
        if (gone) return
        setError(why(e))
        setDone(round)
      },
    )
    return () => {
      gone = true
    }
  }, [api, round])
  return { index, error, busy: done !== round }
}

/** `saved`: the index address in the settings, which Change… starts from when no index was read to name one. */
export function Discover({ plugins, env, saved = '' }: { plugins: readonly PluginInfo[]; env: FlowEnv; saved?: string }): ReactNode {
  const [round, setRound] = useState(0)
  const [changing, setChanging] = useState(false)
  const { open, node } = useFlows(env)
  const { index, error, busy } = useIndex(env.api, round)
  const [query, setQuery] = useState('')
  const installed = new Set(plugins.map((p) => p.id))
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const matches = (p: { name: string; description?: string; author?: string }) =>
    words.every((w) => `${p.name} ${p.description ?? ''} ${p.author ?? ''}`.toLowerCase().includes(w))
  const avail = (index?.entries ?? []).filter((e) => !installed.has(e.id) && matches(e))
  // A linked folder counts, and one the index does not list.
  const have = words.length ? plugins.filter(matches) : []
  const hidden = index?.hidden ?? []
  const change = (
    <button type="button" className="al-small al-ghost" onClick={() => setChanging(true)}>
      Change…
    </button>
  )
  return (
    <>
      <Head title="Plugins" sub="Only plugins you have not installed are listed here." />
      <PluginTabs at="discover" installed={plugins.length} />
      {index ? (
        <p className="idx">
          <Icon name="git" />
          From the index at <code>{index.source.replace(/^https:\/\//, '')}</code>
          {index.fetched ? `, checked ${new Date(index.fetched).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.` : ', not fetched yet.'}
          {/* Not `disabled` while it checks: that would take the keyboard's place away. */}
          <button type="button" className="al-small al-ghost" aria-disabled={busy} onClick={() => !busy && setRound((r) => r + 1)}>
            {busy ? 'Checking…' : 'Check now'}
          </button>
          {change}
        </p>
      ) : null}
      <Updates plugins={plugins} env={env} open={open} />
      {/* What Check now does, for who does not see it. A failure is said by its notice. */}
      <output className="al-sr">
        {round === 0 ? '' : busy ? 'Checking the plugin index' : error ? '' : `The plugin index is checked. ${avail.length === 1 ? '1 plugin is' : `${avail.length} plugins are`} listed.`}
      </output>
      {changing ? (
        <IndexDialog
          api={env.api}
          current={index?.source ?? saved}
          onClose={() => setChanging(false)}
          onDone={() => {
            setChanging(false)
            setRound((r) => r + 1)
          }}
        />
      ) : null}
      {error ? (
        <Notice tone="error" title={index ? 'Can’t check the plugin index' : 'Can’t read the plugin index'} actions={[{ label: 'Change the index…', onClick: () => setChanging(true) }]}>
          {index ? `${error} The list below is the one from before.` : error}
        </Notice>
      ) : null}
      {/* Nothing to search until the index is read. */}
      {index ? (
        <input type="search" className="disc-search" placeholder="Search plugins" aria-label="Search plugins" value={query} onChange={(e) => setQuery(e.target.value)} />
      ) : null}
      {index && have.length ? (
        <p className="have-note">
          <Icon name="check" />
          <span>
            {have.map((p, i) => (
              <Fragment key={p.id}>
                {i === 0 ? '' : i === have.length - 1 ? ' and ' : ', '}
                <a
                  href={`/settings/plugin/${p.id}`}
                  onClick={(ev) => {
                    ev.preventDefault()
                    navigate({ page: 'settings', section: 'plugin', sub: p.id })
                  }}
                >
                  {p.name}
                </a>
              </Fragment>
            ))}
            {have.length === 1 ? ' is installed.' : ' are installed.'}
          </span>
        </p>
      ) : null}
      {index && avail.length === 0 ? (
        have.length ? null : <div className="al-empty">
          <b>{words.length ? 'No plugin matches' : 'Nothing more to install'}</b>
          <span>{words.length ? 'Try other words.' : 'Everything the index lists is installed.'}</span>
        </div>
      ) : (
        <div className="cards">
          {avail.map((e) => (
            <button key={e.id} type="button" className="pcard" onClick={() => navigate({ page: 'settings', section: 'plugin', sub: e.id })}>
              {/* The index has no pictures: this one is made from the entry's icon. */}
              <PluginCard id={e.id} icon={e.icon} api={env.api} />
              <b>{e.name}</b>
              <span className="meta">{`${e.author ? `${e.author}, ` : ''}version ${e.version}`}</span>
              <p>{e.description}</p>
            </button>
          ))}
        </div>
      )}
      {node}
      {hidden.length ? (
        <p className="hidden-note">
          <Icon name="info" />
          {`${hidden.length === 1 ? '1 plugin is' : `${hidden.length} plugins are`} hidden because ${hidden.length === 1 ? 'it needs' : 'they need'} a newer agentloft (${hidden.map((x) => `${x.name} needs ${x.needs}`).join(', ')}).`}
        </p>
      ) : null}
    </>
  )
}

/** A plugin of the index that is not installed: what it is, and Install. */
export function DiscoverDetail({ id, env }: { id: string; env: FlowEnv }): ReactNode {
  const { index, error } = useIndex(env.api)
  const { open, node } = useFlows(env)
  const e: IndexEntry | undefined = index?.entries.find((x) => x.id === id)
  const back = (
    <a
      className="al-btn al-ghost al-small back-link"
      href="/settings/plugins/discover"
      onClick={(ev) => {
        ev.preventDefault()
        navigate({ page: 'settings', section: 'plugins', sub: 'discover' })
      }}
    >
      <Icon name="chevl" />
      Discover
    </a>
  )
  if (error)
    return (
      <>
        {back}
        <Notice tone="error" title="Can’t read the plugin index">
          {error}
        </Notice>
      </>
    )
  if (!index) return back
  if (!e)
    return (
      <>
        {back}
        <div className="al-empty">
          <b>No plugin by that name</b>
          <span>It is not installed, and the index does not list it.</span>
        </div>
      </>
    )
  return (
    <>
      {back}
      <Head
        card={<PluginCard id={e.id} icon={e.icon} api={env.api} />}
        title={e.name}
        sub={`${e.author ? `${e.author}, ` : ''}version ${e.version}`}
        about={e.description}
        right={
          <button type="button" className="al-primary" onClick={() => stageThen(env.api, open, { kind: 'index', id: e.id }, why)}>
            <Icon name="download" />
            Install
          </button>
        }
      />
      <p className="hidden-note">
        <Icon name="info" />
        Install fetches it first, then shows what it asks to do, from its own files, before anything runs.
      </p>
      {node}
    </>
  )
}
