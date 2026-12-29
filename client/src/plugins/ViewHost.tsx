// Where plugin views are drawn. A host (a tab, a split's pane, a group's member, a panel, an overlay, a slot) draws
// core's header and keeps a place under it; the frame layer draws the view's page over that place (`FrameLayer.tsx`),
// so moving the view moves only the place. Core's header names the plugin on every view: a page cannot pass for core.

import { appKeys, chord, parse } from '@agentloft/sdk/keymap.ts'
import { filesOf, placements as viewsOf } from '@agentloft/sdk/layout.ts'
import type { Layout, PlacementId, PluginInfo, Theme, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp, useShownTab, useWin, WinContext } from '../context.ts'
import { forwardedChord, where } from '../keys.ts'
import { palette, resolvedScheme } from '../look.ts'
import { useOwn } from '../own.ts'
import { refusalWords } from '../main/actions.ts'
import { navigate } from '../router.ts'
import type { Files } from '../files/names.ts'
import type { Top } from '../files/dropped.ts'
import { drop, openInSystem, reveal, upload } from '../files/system.ts'
import { viewsOfFiles } from '../files/views.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Icon } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { ActionGroups } from './ActionButtons.tsx'
import type { HostSize, PageError, PageTheme, UploadAsk } from './channel.ts'
import { FrameLayer, UNDER_ANY_DIALOG } from './FrameLayer.tsx'
import { pageKeys } from './frameKeys.ts'
import { Hosts } from './frames.ts'
import { ViewFrame, type Attached, type FrameHandle } from './ViewFrame.tsx'
import { SendToAgent } from '../agents/SendHost.tsx'
import { isOwn, SendLine, SendSplitButton } from '../agents/SendSplit.tsx'
import { fontFamily } from '../terminal/fonts.ts'
import { giveFrameFocus } from './frameFocus.ts'

/** The window's places for frames: one per page, shared by every host and layer in it. */
export const HostsContext = createContext<Hosts>(new Hosts())

/** The place a host keeps for a view's page: the frame layer draws the page over it. */
export function ViewPlace({ placement, height }: { placement: PlacementId; height?: number }): ReactNode {
  const hosts = useContext(HostsContext)
  const off = useRef<(() => void) | null>(null)
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      off.current?.()
      off.current = el ? hosts.set(placement, el) : null
    },
    [hosts, placement],
  )
  return <div className="vplace" ref={ref} style={height === undefined ? undefined : { height }} />
}

/** What a view's state adds to its header when it is not up. */
const WHY: Record<string, string> = { restarting: 'its backend is restarting', stopped: 'its backend stopped' }

/** The header core draws on every view: who drew it, the view's title, not saved, badge and meta, the plugin's
 * buttons, ✕ last. */
export function ViewHeader({
  v,
  placement,
  closable,
  extra,
  notes,
  icons = false,
  titleId,
  onClose,
}: {
  v: ViewInfo | undefined
  placement: PlacementId
  closable: boolean
  /** What the host adds before ✕ (an overlay's key hint and toolbar). */
  extra?: ReactNode
  /** Core's Notes and Send, for a view that takes the person's notes. */
  notes?: ReactNode
  /** In a panel: the plugin's buttons that have an icon are that icon alone. */
  icons?: boolean
  titleId?: string | undefined
  /** Told before the close goes out. */
  onClose?: () => void
}): ReactNode {
  const { guest, actions } = useWin()
  const name = v?.pluginName ?? 'A plugin'
  const title = v?.title || name
  const close = () => {
    onClose?.()
    actions.closeView(placement)
  }
  return (
    <>
    {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header line of buttons, not a form's fieldset */}
    <div className="fh vh" data-notes={notes ? '' : undefined} role="group" aria-label={titleId ? undefined : title} aria-labelledby={titleId}>
      <span className="by" data-alone={name === title || undefined} title={`A view from the plugin ${name}`}>
        {v?.pluginIcon ? <Icon name={v.pluginIcon} /> : null}
        {/* A view named as its plugin says it once. */}
        {name === title ? null : <span className="nm">{name}</span>}
      </span>
      <span className="t" id={titleId}>
        {title}
      </span>
      {v?.dirty ? (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawn dot with a name, not a picture to load
        <span className="dirty" role="img" aria-label="not saved" title={`Not saved: ${name} says so`} />
      ) : null}
      {v?.badge ? (
        <span className="al-badge al-quiet" title={`${v.badge} new`}>
          {v.badge}
        </span>
      ) : null}
      {v?.meta ? <span className="meta">{v.meta}</span> : null}
      {v && WHY[v.backend] ? <span className="meta why">{`· ${WHY[v.backend]}`}</span> : null}
      <span className="sp" />
      {notes}
      {guest ? null : <ActionGroups place="viewFrame" target={{ view: placement }} icons={icons} />}
      {v?.sendTo && !v.notes && !guest ? <SendSplitButton sendTo={v.sendTo} placement={placement} plugin={name} own={isOwn(v.plugin)} /> : null}
      {extra}
      {closable && !guest ? (
        <button
          type="button"
          className="fx"
          aria-label={`Close ${title}`}
          title={v?.dirty ? 'Close: not saved, so it asks first' : 'Close the view'}
          onClick={(e) => {
            e.stopPropagation()
            close()
          }}
        >
          <Icon name="close" />
        </button>
      ) : null}
    </div>
    {v?.sendTo?.typed !== undefined && !guest && !isOwn(v.plugin) ? <SendLine line={v.sendTo.typed} /> : null}
    </>
  )
}

const ItemPane = lazy(() => import('./notes/ItemPane.tsx'))

/** Core's header of a view and the place its page is drawn over, `within` what the host puts under a header. A view that
 * takes the person's notes has them beside its page. */
export function ViewPane({ within = (page) => page, ...head }: { within?: (page: ReactNode) => ReactNode } & Parameters<typeof ViewHeader>[0]): ReactNode {
  const { guest } = useWin()
  const { v, placement } = head
  const plain = (
    <>
      <ViewHeader {...head} />
      {within(<ViewPlace placement={placement} />)}
    </>
  )
  return v?.notes && !guest ? (
    <Suspense fallback={plain}>
      <ItemPane key={placement} {...head} v={v} notes={v.notes} />
    </Suspense>
  ) : (
    plain
  )
}

/** A view where a host puts it: core's header (none where the host has its own, as a lone tab's row does), then the
 * place its page is drawn over. */
export function ViewHost({ placement, header = true, closable = true, focused = false }: { placement: PlacementId; header?: boolean; closable?: boolean; focused?: boolean }): ReactNode {
  const { views } = useWin()
  const v = views.get(placement)
  return (
    <div className={`pane view${focused ? ' focus' : ''}`} data-plugin={v?.plugin} data-view={placement}>
      {header ? <ViewPane v={v} placement={placement} closable={closable} /> : <ViewPlace placement={placement} />}
    </div>
  )
}

/** The design system's colour tokens as the page is given them, and the terminal's font. The colours are the theme's
 * own for the scheme shown, under their plain names (the page adds `--al-`): the window's computed `--al-*` values
 * are `light-dark(…)` text, which a page in a frame cannot resolve (WebKit gives a frame no scheme). */
export function pageTheme(look: { theme: string; scheme: 'system' | 'light' | 'dark' }, mono: { family: string; size: number }): PageTheme {
  return { name: look.theme, scheme: resolvedScheme(look.scheme), colors: { ...palette(look) }, mono }
}

/** The daemon asks this window about closing a view its page marked not saved: close it anyway, or go back to it. */
export function CloseUnsaved({ asked, view, onAnswer }: { asked: { placement: PlacementId } | null; view: ViewInfo | undefined; onAnswer: (close: boolean) => void }): ReactNode {
  const title = view?.title || view?.pluginName || 'this view'
  return (
    <Dialog
      open={asked !== null}
      onClose={() => onAnswer(false)}
      title={`Close ${title}?`}
      width={440}
      foot={
        <>
          <button type="button" className="al-danger" style={{ marginRight: 'auto' }} onClick={() => onAnswer(true)}>
            Close without saving
          </button>
          <button type="button" className="al-primary" data-autofocus onClick={() => onAnswer(false)}>
            Go back to it
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{`${view?.pluginName ?? 'Its plugin'} says ${title} has changes that are not saved. Closing the view loses them.`}</p>
    </Dialog>
  )
}

/** Gives a view's page that is drawn the keys, at once: later they could be taken from where the person went meanwhile. */
export function focusDrawnPage(placement: PlacementId): void {
  const f = document.querySelector<HTMLIFrameElement>(`.vframe[data-placement="${placement}"]:not([hidden]) iframe`)
  if (f) giveFrameFocus(f)
}

/** Gives a view's page the keys, once its frame is drawn (it may be drawn after the host that shows it). */
export function focusPage(placement: PlacementId): void {
  requestAnimationFrame(() => requestAnimationFrame(() => focusDrawnPage(placement)))
}

/** The views the window's own layer draws: the tab row's, and for the owner the panels', the bar's slots and those that
 * show an open file. A guest sees plugin views only as tabs in the main area; overlays have their own layer, in their
 * dialog. */
export function windowPlacements(layout: Layout, guest: boolean, files: Files, views: ReadonlyMap<number, ViewInfo>): PlacementId[] {
  if (guest) return layout.main.flatMap(viewsOf)
  const all = [...layout.main, ...layout.left, ...layout.right, ...layout.bottom]
  return [...all.flatMap(viewsOf), ...layout.slots, ...viewsOfFiles(all.flatMap(filesOf), files, views)]
}

/** Where a view's page reads and posts its blobs: beside its ticket's path (`/v/<ticket>/blob`). */
export function blobBase(url: string): string {
  const m = /^(.*?\/v\/[^/]+)\//.exec(url)
  return m ? `${m[1]}/blob` : ''
}

export const inOverlay = (layout: Layout, placement: PlacementId): boolean => layout.overlays.some((o) => 'placement' in o && o.placement === placement)

/** Which host and panel a view is in now, as its page hears it. */
function hostKind(v: ViewInfo | undefined, placement: PlacementId, layout: Layout | undefined): Pick<HostSize, 'kind' | 'side'> {
  for (const side of ['left', 'right', 'bottom'] as const) if (layout?.[side].some((d) => 'placement' in d && d.placement === placement)) return { kind: 'zone', side }
  // What the view says of its place may be from before the person moved it.
  if (layout && inOverlay(layout, placement)) return { kind: 'overlay' }
  if (layout?.main.flatMap(viewsOf).includes(placement)) return { kind: 'tab' }
  return { kind: v?.place ?? 'tab' }
}

/** The keys a view's page is told: the app's and the person's chords, which it sends on, and the chords its plugin
 * declared for it (the manifest's `keys`), which it keeps, less any of the others. */
export function keysOf(v: ViewInfo | undefined, notes = false): ReturnType<typeof pageKeys> {
  const w = where()
  return pageKeys(
    appKeys({ ...w, notes }),
    (w.plugins ?? []).map((k) => chord(k.shortcut, w.preset) ?? k.shortcut),
    (v?.keys ?? []).map(parse),
  )
}

/** A refused call, as a page's request hears it. */
function wireError(e: unknown): PageError {
  const o = typeof e === 'object' && e !== null ? (e as { code?: unknown; reason?: unknown }) : {}
  const code = typeof o.code === 'string' ? o.code : 'failed'
  return { code, ...(typeof o.reason === 'string' ? { reason: o.reason } : {}), message: e instanceof Error ? e.message : String(e) }
}

/** A number for each live client the session has had, as a frame's key. */
const connections = new WeakMap<object, number>()
let nextConnection = 1
function connectionKey(c: object): number {
  let n = connections.get(c)
  if (n === undefined) {
    n = nextConnection++
    connections.set(c, n)
  }
  return n
}

/** Whether the plugin was granted this right of the protocol, as the daemon says. */
const mayDo = (p: PluginInfo | undefined, right: string): boolean => p?.permissions.some((x) => x.key === `p:${right}`) === true

/** Which tab the window shows, as a view's page hears it: `undefined`, nothing at all, without the right to the terminals
 * and in a guest's window; null while it is not one of the page's own project. */
export function toldTab(shownTab: number | null, v: ViewInfo | undefined, p: PluginInfo | undefined, project: string | undefined, guest: boolean): number | null | undefined {
  if (guest || !mayDo(p, 'terminals.read')) return undefined
  return v?.project !== undefined && v.project === project ? shownTab : null
}

/** Whether a click in a plugin's page is for its backend alone. A link needs the browser's word of the click later on, and so
 * do the desktop app's own doors for files, and a sign-in page: the plugin's own, or that of one whose service it calls, which
 * it may hand the click on to; one file for one click is counted best without waiting for them. */
export function clickEnds(p: PluginInfo | undefined): boolean {
  const signsIn = p?.permissions.some((x) => x.key.startsWith('oauth:') || x.key.startsWith('su:')) === true
  return openInSystem === null && reveal === null && mayDo(p, 'files.open') && !mayDo(p, 'links.open') && !signsIn
}

/** One view's page in the layer: attached to its instance on the daemon, told its size, theme and keys. */
function LiveView({ placement, size, shown, onEscape, handle }: { placement: PlacementId; size: { width: number; height: number }; shown: boolean; onEscape?: () => void; handle?: (h: FrameHandle | null) => void }): ReactNode {
  const { session, model, look, guest } = useApp()
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  // In a project's window, or on a settings page (no layout there; its notices are the page's toasts).
  const win = useContext(WinContext)
  const hosts = useContext(HostsContext)
  const sendToAgent = useContext(SendToAgent)
  const layout = win?.layout
  const notice = win?.notice ?? toast
  const v = model.views[placement]
  const host = hostKind(v, placement, layout)
  // What the file's pane gives the page, for the very file the view was opened for.
  const given = useSyncExternalStore(
    (l) => hosts.subscribe(l),
    () => (v?.file ? hosts.file(v.file.file) : null),
  )
  const file = given !== null && given.generation === v?.file?.generation ? given : null
  // The person's notes on what the view shows: its pane has them (notes/ItemPane.tsx).
  const takes = useSyncExternalStore(
    (l) => hosts.subscribe(l),
    () => (v?.notes && !guest ? hosts.notesOf(placement) : null),
  )
  const { termFont, termSize } = useOwn()
  // As a CSS family list with the terminal's fallbacks: a bare name this computer lacks would leave the page serif.
  const theme = useMemo(() => pageTheme(look, { family: fontFamily(termFont), size: termSize }), [look, termFont, termSize])
  // As the page is asked for: a change of look later goes to the page, and never loads it anew.
  const lookNow = useRef(look)
  useEffect(() => void (lookNow.current = look))
  // A file's notes have a key only while it is in an overlay.
  const keys = keysOf(v, takes !== null || (v?.file !== undefined && layout?.overlays.some((o) => 'file' in o && o.file === v.file!.file)))
  const [attached, setAttached] = useState<(Attached & { instance: number }) | null>(null)
  const page = useRef<FrameHandle | null>(null)

  const attach = useCallback(async (): Promise<Attached> => {
    const a = await session.call('view.attach', { placement, look: { theme: lookNow.current.theme as Theme, scheme: lookNow.current.scheme } }).catch((e: unknown) => {
      throw new Error(refusalWords(e))
    })
    const at = { placement, instance: a.instance }
    const fire = (p: Promise<unknown>) => void p.catch(() => {})
    let said: boolean | null = null
    const mine: Attached & { instance: number } = {
      instance: a.instance,
      url: a.url,
      nonce: a.nonce,
      from: a.from,
      ...(a.params === undefined ? {} : { params: a.params }),
      ...(a.shownTab ? { shownTab: true } : {}),
      post: (data, gesture, id, act) => {
        const req = id && 'req' in id ? id.req : undefined
        const sent = session.call('view.post', { ...at, data: data as never, gesture, ...(act === undefined ? {} : { act }), ...(req === undefined ? {} : { req }) })
        if (id === undefined) return fire(sent)
        if ('req' in id) {
          // A request the daemon refused is answered here, at once: no backend will.
          sent.catch((e: unknown) => page.current?.send({ t: 'msg', data: null, re: id.req, error: wireError(e) }))
          return
        }
        // A post is done when the daemon's view.post answers; refused, with its code and reason.
        const n = id.post
        sent.then(
          () => page.current?.send({ t: 'done', id: n }),
          (e: unknown) => page.current?.send({ t: 'done', id: n, error: wireError(e) }),
        )
      },
      // Told only when it changes: a page may say so on every keystroke.
      dirty: (dirty) => {
        if (dirty === said) return
        said = dirty
        fire(session.call('view.dirty', { ...at, dirty }))
      },
      act: async (act, gesture, press) => void (await session.call('view.act', { ...at, act, gesture, ...(press === undefined ? {} : { press }) })),
      shown: (s) => fire(session.call('view.shown', { ...at, shown: s })),
      left: () => fire(session.call('view.left', at)),
      detach: () => {
        setAttached((x) => (x?.instance === a.instance ? null : x))
        fire(session.call('view.detach', at))
      },
    }
    setAttached(mine)
    return mine
  }, [session, placement])

  // The backend's messages for this instance go to its page.
  const instance = attached?.instance ?? null
  useEffect(() => {
    if (instance === null) return
    let off = () => {}
    const watch = (c: typeof session.client) => {
      off()
      off = c
        ? c.on('view.message', (d) => {
            if (d.placement !== placement || d.instance !== instance) return
            page.current?.send({ t: 'msg', data: d.data, ...(d.re === undefined ? {} : { re: d.re }), ...(d.error ? { error: d.error } : {}) })
          })
        : () => {}
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      off()
      stop()
    }
  }, [session, placement, instance])

  // Shown or hidden in this window: the daemon tells the backend.
  useEffect(() => {
    if (attached) attached.shown(shown)
    // Out of sight, its timers may be slow: what is typed in it comes now.
    if (!shown) page.current?.send({ t: 'flush', id: 0 })
  }, [attached, shown])

  const plugin = v ? model.plugins?.find((p) => p.id === v.plugin) : undefined
  const told = toldTab(useShownTab(), v, plugin, win?.project?.id, guest)

  /** Into the project of the view, or of the window for one that is every project's. */
  const into = model.projects.find((p) => p.id === (v?.project ?? win?.project?.id))
  const onUpload =
    upload && into && !guest && v
      ? async ({ folder, files }: UploadAsk, gesture: boolean, signal: AbortSignal, heard: (sent: number, total: number) => void): Promise<{ paths: (string | null)[] } | { error: PageError }> => {
          const how = await upload!(session, { project: into.id, folder, files, view: placement }, { projectName: into.name, signal, heard, ...(gesture ? {} : { asks: v.pluginName }) })
          return how.cancelled ? { error: { code: 'cancelled' } } : how.error ? { error: how.error } : { paths: how.paths }
        }
      : null

  const onDrop =
    into && !guest && v
      ? async (folder: string, tops: Top[], signal: AbortSignal) => (await drop(session, { project: into.id, folder, view: placement, tops }, { projectName: into.name, signal })).paths
      : null

  const restart = () => {
    if (v) session.call('plugin.restart', { plugin: v.plugin, ...(v.project ? { project: v.project } : {}) }).catch((e: unknown) => notice(refusalWords(e), { error: true }))
  }
  // A page is attached over a live connection, and each connection attaches it afresh: an instance is the connection's.
  if (!live)
    return (
      <div className="vbody" data-view-state="loading">
        <output className="vload">Connecting to agentloft…</output>
      </div>
    )
  // A leaf can come before its view's info (a guest's layout grows first, the view a moment later): it waits for it.
  // So does a file's view for its file, which the pane looks at first, and one with notes for its pane's part of them.
  if (!v || (v.file && !file) || (v.notes && !guest && !takes))
    return (
      <div className="vbody" data-view-state="loading">
        <output className="vload">Opening the view…</output>
      </div>
    )
  return (
    <ViewFrame
      key={connectionKey(live)}
      pluginName={v?.pluginName ?? 'A plugin'}
      title={v?.title || (v?.pluginName ?? '')}
      backend={v?.backend ?? 'up'}
      host={{ ...host, ...size }}
      theme={theme}
      keys={keys}
      blob={attached ? blobBase(attached.url) : ''}
      attach={attach}
      clickEnds={clickEnds(plugin)}
      {...(told === undefined ? {} : { shownTab: told })}
      {...(file ? { file } : {})}
      {...(takes ? { notes: takes } : {})}
      {...(onEscape ? { onEscape } : {})}
      onChord={(c) => void forwardedChord(c)}
      // Only a settings view sizes to its page; anywhere else the place decides.
      {...(host.kind === 'settings' ? { onHeight: (px: number) => hosts.setHeight(placement, px) } : {})}
      {...(guest ? { guest: true } : { onStart: restart, onLog: () => v && navigate({ page: 'settings', section: 'plugin', sub: v.plugin }) })}
      // One with notes sends by core's own button alone, as the daemon holds it to.
      {...(v.notes ? { onSendToAgent: () => Promise.resolve({ code: 'refused', reason: 'notAllowed' }) } : sendToAgent && !guest ? { onSendToAgent: (ask: { text?: string; typed?: string; to?: number }, signal: AbortSignal) => sendToAgent(placement, v.pluginName, ask, signal) } : {})}
      {...(onDrop ? { onDrop } : {})}
      {...(onUpload ? { onUpload } : {})}
      {...(onDrop || onUpload ? { onNoUpload: (why: string) => toast(why, { error: true }) } : {})}
      handle={(h) => {
        page.current = h
        handle?.(h)
      }}
    />
  )
}

/** A settings view's card: as tall as its page says its content is, within these; past the most, the page scrolls. */
export const SETTINGS_VIEW_MIN = 48
export const SETTINGS_VIEW_MAX = 800

/** A plugin's standing settings view, on its settings page under its rows: core's heading names it, the page is
 * drawn in core's card by a layer of its own. */
export function SettingsView({ placement }: { placement: PlacementId }): ReactNode {
  const { model } = useApp()
  const [hosts] = useState(() => new Hosts())
  const said = useSyncExternalStore(
    (l) => hosts.subscribe(l),
    () => hosts.height(placement),
  )
  const v = model.views[placement]
  const name = v?.title || 'Its own settings'
  return (
    <HostsContext.Provider value={hosts}>
      <section className="al-set-group sv-group" aria-label={name}>
        <div className="al-set-head">
          <div>
            <h2>{name}</h2>
            <p>{`Drawn by ${v?.pluginName ?? 'the plugin'}.`}</p>
          </div>
        </div>
        <div className="al-set-card sv" data-plugin={v?.plugin}>
          <ViewPlace placement={placement} {...(said === null ? {} : { height: Math.min(SETTINGS_VIEW_MAX, Math.max(SETTINGS_VIEW_MIN, said)) })} />
        </div>
        {/* Inside the group, so the next group keeps its space after this one, and part of what scrolls, so that the wheel over the
            page scrolls Settings once the page itself has nothing to scroll. */}
        <ViewLayer placements={[placement]} className="along" />
      </section>
    </HostsContext.Provider>
  )
}

/** A layer of view frames: the window's (main area, panels, slots), or the overlay dialog's own. */
export function ViewLayer({ placements, under = UNDER_ANY_DIALOG, className, onEscape, handle }: { placements: readonly PlacementId[]; under?: string; className?: string; onEscape?: (p: PlacementId) => void; handle?: (p: PlacementId, h: FrameHandle | null) => void }): ReactNode {
  const hosts = useContext(HostsContext)
  const { model } = useApp()
  const [sizes, setSizes] = useState<Readonly<Record<number, { width: number; height: number }>>>({})
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set())
  return (
    <FrameLayer
      hosts={hosts}
      placements={placements}
      fileOf={(p) => model.views[p]?.file?.file}
      under={under}
      {...(className ? { className } : {})}
      onSize={(p, width, height) => setSizes((s) => ({ ...s, [p]: { width, height } }))}
      onShown={(p, on) =>
        setShown((s) => {
          const n = new Set(s)
          if (on) n.add(p)
          else n.delete(p)
          return n
        })
      }
      frame={(p) => (
        <LiveView
          placement={p}
          size={sizes[p] ?? { width: 0, height: 0 }}
          shown={shown.has(p)}
          {...(onEscape ? { onEscape: () => onEscape(p) } : {})}
          {...(handle ? { handle: (h: FrameHandle | null) => handle(p, h) } : {})}
        />
      )}
    />
  )
}
