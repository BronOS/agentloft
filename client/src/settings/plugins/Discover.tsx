// Settings › Plugins › Discover: what the plugin index lists and is not installed. The index's words are only a
// listing: Install fetches the plugin and the approval reads its own manifest at that commit.

import { useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { navigate } from '../../router.ts'
import { Icon, Notice } from '../../ui/kit.tsx'
import { Head } from '../parts.tsx'
import { PluginIcon } from './Approve.tsx'
import { stageThen, useFlows, type FlowEnv } from './flows.tsx'
import { IndexDialog } from './IndexDialog.tsx'
import { PluginTabs } from './Installed.tsx'
import type { IndexEntry, PluginApi, PluginInfo } from './shapes.ts'
import './plugins.css'

type Index = Awaited<ReturnType<PluginApi['indexList']>>

/** The index as the daemon read it; `round` > 0 asks it to fetch again (after the address changed). */
function useIndex(api: PluginApi, round = 0): { index: Index | null; error: string | null } {
  const [index, setIndex] = useState<Index | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let gone = false
    const read = round > 0 ? api.indexList(true) : api.indexList()
    read.then(
      (i) => {
        if (gone) return
        setIndex(i)
        setError(null)
      },
      (e: unknown) => !gone && setError(why(e)),
    )
    return () => {
      gone = true
    }
  }, [api, round])
  return { index, error }
}

/** `saved`: the index address in the settings, which Change… starts from when no index was read to name one. */
export function Discover({ plugins, env, saved = '' }: { plugins: readonly PluginInfo[]; env: FlowEnv; saved?: string }): ReactNode {
  const [round, setRound] = useState(0)
  const [changing, setChanging] = useState(false)
  const { index, error } = useIndex(env.api, round)
  const [query, setQuery] = useState('')
  const installed = new Set(plugins.map((p) => p.id))
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const avail = (index?.entries ?? []).filter(
    (e) => !installed.has(e.id) && words.every((w) => `${e.name} ${e.description} ${e.author ?? ''}`.toLowerCase().includes(w)),
  )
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
          {change}
        </p>
      ) : null}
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
        <Notice tone="error" title="Can’t read the plugin index" actions={[{ label: 'Change the index…', onClick: () => setChanging(true) }]}>
          {error}
        </Notice>
      ) : null}
      {/* Nothing to search until the index is read. */}
      {index ? (
        <input type="search" className="disc-search" placeholder="Search plugins" aria-label="Search plugins" value={query} onChange={(e) => setQuery(e.target.value)} />
      ) : null}
      {index && avail.length === 0 ? (
        <div className="al-empty">
          <b>{words.length ? 'No plugin matches' : 'Nothing more to install'}</b>
          <span>{words.length ? 'Try other words.' : 'Everything the index lists is installed.'}</span>
        </div>
      ) : (
        <div className="cards">
          {avail.map((e) => (
            <button key={e.id} type="button" className="pcard" onClick={() => navigate({ page: 'settings', section: 'plugin', sub: e.id })}>
              <div className="top">
                <PluginIcon icon={e.icon} />
                <div>
                  <b>{e.name}</b>
                  <div className="meta">{`${e.author ? `${e.author}, ` : ''}version ${e.version}`}</div>
                </div>
              </div>
              <p>{e.description}</p>
            </button>
          ))}
        </div>
      )}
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
      <div className="detail-head">
        <PluginIcon icon={e.icon} />
        <div className="t">
          <h1>{e.name}</h1>
          <div className="al-subtle">{`${e.author ? `${e.author}, ` : ''}version ${e.version}`}</div>
          <p>{e.description}</p>
        </div>
        <button type="button" className="al-primary" onClick={() => stageThen(env.api, open, { kind: 'index', id: e.id }, why)}>
          <Icon name="download" />
          Install
        </button>
      </div>
      <p className="hidden-note">
        <Icon name="info" />
        Install fetches it first, then shows what it asks to do, from its own files, before anything runs.
      </p>
      {node}
    </>
  )
}
