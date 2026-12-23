// The app: which page the session's state and the route call for, and the look applied to the page.

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { App as AppCtx } from './context.ts'
import { setWhere, where } from './keys.ts'
import { appearanceOf, applyCloseButton, applyLook, palette, storedLook, watchSystemScheme, type Look } from './look.ts'
import { downNotice } from './main/actions.ts'
import { Main } from './main/Main.tsx'
import { useRoute } from './router.ts'
import { AccessEnded, Page, SignIn, VersionMismatch } from './session/pair.tsx'
import type { Session } from './session/session.ts'
import { Settings } from './settings/Settings.tsx'
import { Notice, SecondsUntil } from './ui/kit.tsx'

const systemDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches

export function App({ session }: { session: Session }) {
  const view = useSyncExternalStore(session.subscribe, session.getView)
  const route = useRoute()
  const dark = useSyncExternalStore(watchSystemScheme, systemDark)
  const settings = view.model?.settings ?? null
  // The owner's look is a setting kept by the daemon; a guest's is its own browser's.
  const stored = useMemo(() => storedLook(localStorage), [])
  const theme = settings?.theme ?? stored.theme
  const scheme = settings?.scheme ?? stored.scheme
  // `dark` is in the key so a System look is recomputed when the system changes.
  const look: Look = useMemo(() => ({ theme, scheme, dark }) as Look, [theme, scheme, dark])

  useEffect(() => {
    if (settings) applyLook(look, localStorage)
    session.setAppearance(appearanceOf(palette(look)))
  }, [look, settings, session])

  const closeButton = settings?.closeButton
  useEffect(() => applyCloseButton(document.documentElement, closeButton), [closeButton])

  // The keys follow the settings: this kind of device's preset, the New tab menu's own shortcuts, the plugins' keys.
  useEffect(() => {
    if (!settings) return
    const { mac } = where()
    const { keyPreset } = settings
    setWhere({
      preset: mac ? keyPreset.mac : keyPreset.other,
      otherPreset: mac ? keyPreset.other : keyPreset.mac,
      entries: settings.newTabMenu.flatMap((e) => (e.shortcut ? [{ entry: e.id, shortcut: e.shortcut, scope: e.scope }] : [])),
      plugins: settings.pluginKeys,
    })
  }, [settings])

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
      {route.page === 'settings' && !guest ? (
        <Settings section={route.section} sub={route.sub} />
      ) : (
        <Main
          route={
            route.page === 'main'
              ? route
              : route.page === 'guest'
                ? { ...(route.terminal !== undefined && { terminal: route.terminal }), ...(route.view !== undefined && { view: route.view }), ...(route.web !== undefined && { web: route.web }) }
                : {}
          }
        />
      )}
    </AppCtx.Provider>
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
