// The page's entry. A link's secret is read from the fragment and stripped from the address bar before anything
// else runs (and before React renders, so a remount can never post it twice). Then one session for the route's role.

import '@xterm/xterm/css/xterm.css'
import './app.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { routePath, startRoute } from './session/routes.ts'
import { LinkFailed, Redeeming, redeemLink } from './session/pair.tsx'
import { Session } from './session/session.ts'
import { tellApp } from './session/tellApp.ts'
import { resetRouter } from './router.ts'
import { appWindow, bridge, remoteWindow } from '@agentloft/sdk/bridge.ts'
import { guardDrops } from './terminal/takesFiles.ts'
import { guardFrameFocus, pressedIn } from './plugins/frameFocus.ts'

const root = createRoot(document.getElementById('app')!)

const app = appWindow

// On macOS the app hides the system's title bar: the page's title row takes its place (app.css, main/bar.css), leaving
// the window buttons room except in full screen, where they hide.
if (app?.platform === 'mac') {
  const html = document.documentElement
  html.dataset.titlebar = 'inset'
  const full = (on: boolean) => html.toggleAttribute('data-fullscreen', on)
  app.onFullScreen(full)
  app.fullScreen().then(full, () => {})
}

// A plugin's page gets the focus only when the person or this window moves it there. In the desktop app the app reads
// the mouse too: a press inside the frame, which this page never sees, is the person's.
guardFrameFocus(document, app ? { pressedIn: (f) => pressedIn(app, f) } : {})

guardDrops(window)

function start(role: 'owner' | 'guest'): void {
  resetRouter()
  const session = new Session({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    role,
    keys: localStorage,
    flags: sessionStorage,
    reload: () => location.reload(),
    // On this computer, in the desktop app: a one-time window ticket from the app for each connection, never a stored key.
    ...(bridge ? { credential: () => bridge!.ticket() } : {}),
  })
  session.start()
  if (remoteWindow && role === 'owner') tellApp(session, remoteWindow)
  root.render(
    <StrictMode>
      <App session={session} />
    </StrictMode>,
  )
}

async function boot(): Promise<void> {
  if (bridge) return start('owner')
  const route = startRoute(location.pathname, localStorage)
  if (route.page === 'open' || route.page === 'join') {
    const kind = route.page === 'open' ? 'pair' : 'invite'
    const pending = redeemLink(kind, { here: location, history, keys: localStorage })
    root.render(<Redeeming />)
    const result = await pending
    if (!result.ok) {
      void remoteWindow?.report({ kind: 'linkFailed', reason: result.reason }).catch(() => {})
      root.render(<LinkFailed kind={kind} reason={result.reason} />)
      // A new link opened in this tab changes only the fragment, which loads nothing: start over with it.
      addEventListener('hashchange', () => location.reload(), { once: true })
      return
    }
    start(kind === 'pair' ? 'owner' : 'guest')
    return
  }
  if (routePath(route) !== location.pathname && route.page === 'guest') history.replaceState(null, '', routePath(route))
  start(route.page === 'guest' ? 'guest' : 'owner')
}

void boot()
