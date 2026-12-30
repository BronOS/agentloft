// The app: which page the session's state and the route call for, and the look applied to the page.

import { lazy, Suspense, useEffect, useMemo, useSyncExternalStore } from 'react'
import { App as AppCtx } from './context.ts'
import { PRESETS } from '@agentloft/sdk/client-settings.ts'
import { setWhere, where } from './keys.ts'
import { appearanceOf, applyCloseButton, applyLook, knownTheme, palette, watchSystemScheme, type Look } from './look.ts'
import { downNotice } from './main/actions.ts'
import { Main } from './main/Main.tsx'
import { seedOwn, useOwn, useUnseeded } from './own.ts'
import { useRoute } from './router.ts'
import { AccessEnded, Page, SignIn, VersionMismatch } from './session/pair.tsx'
import type { Session } from './session/session.ts'
import type { Settings as SettingsPage } from './settings/Settings.tsx'
import { NewClients } from './settings/NewClients.tsx'
import { Notice, SecondsUntil } from './ui/kit.tsx'

/** Settings is a file of its own, fetched once the window has drawn. A daemon updated meanwhile serves another one. */
const loadSettings = () =>
  import('./settings/Settings.tsx').then(
    (m) => ({ default: m.Settings }),
    () => ({ default: SettingsGone as typeof SettingsPage }),
  )
const Settings = lazy(loadSettings)

const systemDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches

export function App({ session }: { session: Session }) {
  const view = useSyncExternalStore(session.subscribe, session.getView)
  const route = useRoute()
  const dark = useSyncExternalStore(watchSystemScheme, systemDark)
  const settings = view.model?.settings ?? null
  // The look and the keys are this client's own.
  const { theme: chosen, scheme, closeButton, preset, commandKeys, pluginKeys } = useOwn()
  const theme = knownTheme(chosen)
  const unseeded = useUnseeded()
  useEffect(() => {
    if (settings && unseeded) seedOwn(settings)
  }, [settings, unseeded])
  // `dark` is in the key so a System look is recomputed when the system changes.
  const look: Look = useMemo(() => ({ theme, scheme, dark }) as Look, [theme, scheme, dark])

  useEffect(() => {
    applyLook(look, localStorage)
    session.setAppearance(appearanceOf(palette(look)))
  }, [look, session])

  useEffect(() => applyCloseButton(document.documentElement, closeButton), [closeButton])

  const owner = session.role === 'owner'
  const ready = view.model !== null
  useEffect(() => {
    if (!owner || !ready) return
    const t = setTimeout(() => void loadSettings(), 1000)
    return () => clearTimeout(t)
  }, [owner, ready])

  // The keys: this client's scheme and its own keys, for commands and for plugins' actions, and the shortcuts of the daemon's New tab menu.
  useEffect(() => {
    setWhere({
      preset,
      otherPreset: where().mac ? PRESETS.other : PRESETS.mac,
      entries: (settings?.newTabMenu ?? []).flatMap((e) => (e.shortcut ? [{ entry: e.id, shortcut: e.shortcut, scope: e.scope }] : [])),
      keys: commandKeys,
      plugins: pluginKeys,
    })
  }, [settings, preset, commandKeys, pluginKeys])

  switch (view.status.kind) {
    case 'signedOut':
      return <SignIn />
    case 'ended':
      return <AccessEnded />
    case 'mismatch':
      return <VersionMismatch />
    default:
      break
  }
  const model = view.model
  const guest = session.role === 'guest'
  if (!model) {
    const down = downNotice(view.status, guest)
    return (
      <Page>
        {view.status.kind === 'reconnecting' && down ? (
          <Notice tone="warn" title={down.title} actions={[{ label: 'Try now', primary: true, onClick: () => session.retryNow() }]}>
            {down.text} Trying again in <SecondsUntil key={view.status.at} at={view.status.at} /> s.
          </Notice>
        ) : down ? (
          // Stopped on purpose: said so, with no countdown; the page comes back by itself once it runs again.
          <Notice tone="off" title={down.title}>
            {down.text}
          </Notice>
        ) : (
          <p>Connecting to agentloft…</p>
        )}
      </Page>
    )
  }
  const ctx = { session, model, look, guest }
  return (
    <AppCtx.Provider value={ctx}>
      {view.updated ? <UpdatedBar /> : null}
      {guest ? null : <NewClients />}
      {route.page === 'settings' && !guest ? (
        <Suspense>
          <Settings section={route.section} sub={route.sub} />
        </Suspense>
      ) : (
        <Main
          route={
            route.page === 'main'
              ? route
              : route.page === 'guest'
                ? { ...(route.terminal !== undefined && { terminal: route.terminal }), ...(route.view !== undefined && { view: route.view }), ...(route.web !== undefined && { web: route.web }), ...(route.file !== undefined && { file: route.file }) }
                : {}
          }
        />
      )}
    </AppCtx.Provider>
  )
}

function SettingsGone() {
  return (
    <Page>
      <Notice tone="warn" title="Settings could not be loaded" actions={[{ label: 'Reload', primary: true, onClick: () => location.reload() }]}>
        agentloft was updated or stopped while this page was open.
      </Notice>
    </Page>
  )
}

/** The daemon now serves a newer client than this page: say so, and leave the reload to the person. */
function UpdatedBar() {
  return (
    <div className="update-bar">
      <output>agentloft was updated.</output>
      <button type="button" className="al-small al-primary" onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  )
}
