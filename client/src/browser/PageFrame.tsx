// One page of the Browser in this window: its controls, and the page or what stands in its place (a question, a
// refusal, nothing yet). The daemon says what to load, for each load anew; this window says what became of it.
//
// A browser shows it in a sandboxed frame, which keeps its own origin and can never move this window. The desktop app
// shows it in a `<webview>`, vetted by the app's main process (ADR 0042), which also shows sites that refuse frames.

import { appWindow, bridge } from '@agentloft/sdk/bridge.ts'
import type { PageId, PageInfo, PageLoad, PagePlace } from '@agentloft/sdk/protocol.gen.ts'
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useApp, useWin } from '../context.ts'
import { refusalWords } from '../main/actions.ts'
import { allowFolder } from '../main/folders.ts'
import { grabberGone, onFrameGrab } from '../plugins/frameFocus.ts'
import { Icon, Notice } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { lazyDialog } from '../ui/lazyDialog.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { toast } from '../ui/toast.tsx'
import { ADDRESS_ICON, addressKind, follow, pageName, refusal, type Trail } from './names.ts'
import { WebFrame } from './WebFrame.tsx'
import { WebView, type WebViewHandle } from './WebView.tsx'

const Folders = lazyDialog(() => import('./Folders.tsx').then((m) => m.Folders))

/** How often a page asks again for a server that did not answer, while it is in sight. */
const RETRY_MS = 3000

export const PLACES: Record<PagePlace, { label: string; icon: IconName }> = {
  panel: { label: 'Move to the right panel', icon: 'panelR' },
  tab: { label: 'Move to a tab', icon: 'window' },
  overlay: { label: 'Move to an overlay', icon: 'stack' },
}

export function PageFrame({ page, shown }: { page: PageId; shown: boolean }): ReactNode {
  const { model, guest } = useApp()
  const p = model.pages[page]
  if (guest)
    return (
      <div className="br">
        <div className="blank">
          <b>The host has a page open here</b>
          <span>Pages are not shared with guests yet.</span>
        </div>
      </div>
    )
  if (!p)
    return (
      <div className="br">
        <output className="vload">Opening the page…</output>
      </div>
    )
  return <OwnersPage p={p} shown={shown} />
}

/** One of the controls: an icon with its name. */
function Tool({ label, icon, off, onClick }: { label: string; icon: IconName; off: boolean; onClick: () => void }): ReactNode {
  return (
    <button type="button" className="al-ghost al-icon al-small" aria-label={label} title={label} disabled={off} onClick={onClick}>
      <Icon name={icon} />
    </button>
  )
}

function OwnersPage({ p, shown }: { p: PageInfo; shown: boolean }): ReactNode {
  const { session } = useApp()
  const win = useWin()
  const { project, tabs, layout, actions, notice } = win
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  const page = p.id
  /** What the daemon said to load, and for which of the page's loads. */
  const [got, setGot] = useState<{ loads: number; load: PageLoad; retry: number } | null>(null)
  const [retry, setRetry] = useState(0)
  /** An address typed here that was refused: said over the page, which stays as it was. */
  const [refused, setRefused] = useState<{ address: string; reason: string; loads: number } | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [folders, setFolders] = useState(false)
  const [trail, setTrail] = useState<Trail>({ loads: p.loads, list: [p.address], at: 0 })
  const web = useRef<WebViewHandle | null>(null)
  const [can, setCan] = useState({ back: false, forward: false })

  // The page went on to another load, from here or by an agent.
  const next = follow(trail, p.loads, p.address)
  if (next !== trail) setTrail(next)
  if (refused && refused.loads !== p.loads) setRefused(null)

  useEffect(() => {
    if (!live) return
    let on = true
    session.call('browser.load', { page }).then(
      (r) => on && setGot({ ...r, retry }),
      (e: unknown) => on && setGot({ loads: p.loads, load: { kind: 'refused', reason: refusalWords(e) }, retry }),
    )
    return () => {
      on = false
    }
  }, [session, live, page, p.loads, retry])

  const load = got?.load ?? null
  const kind = addressKind(p.address)
  const waits = shown && kind === 'server' && load?.kind === 'refused'
  useEffect(() => {
    if (!waits) return
    const t = setInterval(() => setRetry((n) => n + 1), RETRY_MS)
    return () => clearInterval(t)
  }, [waits])

  const loads = got?.loads ?? 0
  // ADR 0032: a page that took the keyboard without the person's click gave it back; the second time in one load it is
  // unloaded until the person shows it again.
  const area = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState<number | null>(null)
  useEffect(() => {
    let grabs = 0
    return onFrameGrab((f) => {
      if (area.current?.contains(f) && ++grabs >= 2) setPaused(loads)
    })
  }, [loads])
  // Only a window on this computer's own daemon has the `<webview>`; one on another shows a page as a browser does,
  // and a browser never frames a plain http page in an https one.
  const mixed = !bridge && location.protocol === 'https:' && load?.kind === 'url' && load.url.startsWith('http:')
  const isPaused = paused === loads && load?.kind === 'url'
  useLayoutEffect(() => {
    if (isPaused) grabberGone()
  }, [isPaused])
  const report = useCallback(
    (r: { url?: string; title?: string; failed?: string }) => void session.call('browser.report', { page, loads, ...r }).catch(() => {}),
    [session, page, loads],
  )

  const fail = (e: unknown) => notice(refusalWords(e), { error: true })
  const go = (address: string, back?: Trail) => {
    session.call('browser.go', { page, address }).then(
      () => setDraft(null),
      (e: unknown) => {
        if (back) setTrail(back)
        setRefused({ address, reason: refusalWords(e), loads: p.loads })
      },
    )
  }
  const step = (by: 1 | -1) => {
    if (bridge) return web.current?.step(by)
    const to = trail.list[trail.at + by]
    if (to === undefined) return
    setTrail({ ...trail, at: trail.at + by })
    go(to, trail)
  }
  const reload = () => {
    setRefused(null)
    session.call('browser.reload', { page }).catch(fail)
  }
  const outside = () => {
    if (load?.kind !== 'url') return
    // A site's own address as it is now; a file's only the daemon knows.
    const url = kind === 'file' ? load.url : p.address
    if (appWindow) void appWindow.openLink(url).catch(fail)
    else window.open(url, '_blank', 'noopener')
  }
  const allow = async (folder: string) => {
    if (!project) return
    try {
      if (!(await allowFolder(session, project.id, folder, false))) return
      toast(`Showing files from ${folder}`)
    } catch (e) {
      fail(e)
    }
  }

  const back = bridge ? can.back : trail.at > 0
  const forward = bridge ? can.forward : trail.at < trail.list.length - 1
  const blank = !p.address
  const at: PagePlace | null = layout.overlays.some((o) => 'page' in o && o.page === page)
    ? 'overlay'
    : layout.right.some((d) => 'page' in d && d.page === page)
      ? 'panel'
      : layout.main.some((t) => t.kind === 'page' && t.page === page)
        ? 'tab'
        : null
  const name = pageName(p, page)

  /** What stands in the page's place, if the page itself does not. */
  const instead = (): ReactNode => {
    if (refused) {
      const said = refusal(refused.reason, refused.address)
      return (
        <div className="say">
          <Notice tone="error" title={said.title} actions={[{ label: blank ? 'OK' : `Back to ${name}`, primary: true, onClick: () => (setRefused(null), setDraft(null)) }]}>
            {said.text}
          </Notice>
        </div>
      )
    }
    if (!live) return <output className="vload">Connecting to agentloft…</output>
    if (!load) return <output className="vload">Opening the page…</output>
    switch (load.kind) {
      case 'blank':
        return (
          <div className="blank">
            <b>Type an address or a file name above</b>
            <span>Or ask an agent to show you something.</span>
          </div>
        )
      case 'askFolder': {
        const by = p.openedBy !== undefined && p.openedBy !== null ? tabs.get(p.openedBy) : undefined
        const file = p.address.split('/').at(-1)
        const where = project?.name ?? 'this project'
        return (
          <div className="say">
            <Notice
              icon="folder"
              title={`Show files from ${load.folder} in ${where}?`}
              actions={[
                { label: 'Show this folder', primary: true, onClick: () => void allow(load.folder) },
                { label: 'Don’t show', ghost: true, onClick: () => go('') },
              ]}
            >
              {by ? `${by.title} wants to show you ${file} from there. ` : `${file} is there. `}{where} can then show any file in that folder, until you take it back.
            </Notice>
          </div>
        )
      }
      case 'refused': {
        const said = refusal(load.reason, p.address)
        return (
          <div className="say">
            {/* Asked again every few seconds: said once. */}
            <Notice tone="error" title={said.title} actions={[{ label: 'Try again', primary: true, onClick: reload }]}>
              {said.text}
            </Notice>
          </div>
        )
      }
      case 'notFromElsewhere':
        return (
          <div className="say">
            <Notice title={kind === 'file' ? 'Files are shown only on their own computer' : `${name} runs on the daemon’s computer`}>
              This window is on another one, where that address would mean something else. Open it in a window there.
            </Notice>
          </div>
        )
      case 'url': {
        if (mixed)
          return (
            <div className="say">
              <Notice title={`${name} can’t be shown in this window`} actions={[{ label: appWindow ? 'Open in the browser' : 'Open in a new tab', primary: true, onClick: outside }]}>
                It is a plain http site, and a browser shows none inside an https page.
              </Notice>
            </div>
          )
        if (isPaused)
          return (
            <div className="say">
              <Notice tone="error" title={`${name} was paused`} actions={[{ label: 'Show it again', primary: true, onClick: reload }]}>
                It took the keyboard without your click, so agentloft gave the keys back to where you were and paused it.
              </Notice>
            </div>
          )
        if (p.state.kind === 'failed' && bridge) {
          const said = refusal(p.state.reason, p.address)
          return (
            <div className="say">
              <Notice
                tone="error"
                title={said.title}
                actions={[
                  { label: 'Try again', primary: true, onClick: reload },
                  { label: 'Open in your browser', ghost: true, onClick: outside },
                ]}
              >
                {said.text}
              </Notice>
            </div>
          )
        }
        if (!load.refusesFraming || bridge) return null
        const host = pageName({ ...p, title: '' }, page)
        return (
          <div className="say">
            <Notice title={`${host} can’t be shown inside another page`} actions={[{ label: 'Open in a new tab', primary: true, onClick: outside }]}>
              The site forbids it. It opens in a browser tab instead, or here in the desktop app.
            </Notice>
          </div>
        )
      }
    }
  }
  const over = instead()

  return (
    <div className="br">
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a line of controls, not a form's fieldset */}
      <div className="tbar" role="group" aria-label="Browser controls">
        <Tool label="Back" icon="chevl" off={!back} onClick={() => step(-1)} />
        <Tool label="Forward" icon="chevr" off={!forward} onClick={() => step(1)} />
        <Tool label="Reload" icon="refresh" off={blank} onClick={reload} />
        <div className="addr">
          <Icon name={ADDRESS_ICON[kind]} />
          <input
            type="text"
            aria-label="Address or file"
            placeholder="Address or file"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            value={draft ?? p.address}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onBlur={() => !refused && setDraft((d) => (d === p.address ? null : d))}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') go(e.currentTarget.value)
              else if (e.key === 'Escape') {
                e.stopPropagation()
                setDraft(null)
              }
            }}
          />
        </div>
        <Tool label="Open in your browser" icon="external" off={load?.kind !== 'url'} onClick={outside} />
        <Menu
          label="More"
          trigger={(t) => (
            <button type="button" className="al-ghost al-icon al-small" aria-label="More" title="More" {...t}>
              <Icon name="dots" />
            </button>
          )}
        >
          {(Object.keys(PLACES) as PagePlace[])
            .filter((k) => k !== at)
            .map((k) => (
              <MenuItem key={k} onSelect={() => void actions.placePage(page, k)}>
                <Icon name={PLACES[k].icon} />
                <span className="al-lbl">{PLACES[k].label}</span>
              </MenuItem>
            ))}
          <hr />
          <MenuItem onSelect={() => setFolders(true)}>
            <Icon name="folder" />
            <span className="al-lbl">Folders this project may show…</span>
          </MenuItem>
        </Menu>
      </div>
      <div className="pg" ref={area}>
        {over}
        {load?.kind === 'url' && !isPaused && !mixed && (bridge || !load.refusesFraming) ? (
          bridge ? (
            <WebView ref={web} url={load.url} loads={loads} name={name} hidden={over !== null} onReport={report} onCan={setCan} />
          ) : (
            <WebFrame url={load.url} load={`${loads}/${got?.retry}`} name={name} hidden={over !== null} onLoad={() => report({})} />
          )
        ) : null}
      </div>
      {folders && project ? (
        <Suspense fallback={null}>
          <Folders project={project} onClose={() => setFolders(false)} />
        </Suspense>
      ) : null}
    </div>
  )
}
