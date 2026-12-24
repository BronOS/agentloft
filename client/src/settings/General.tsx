// Settings › General: what happens to sessions when the app quits, whether agentloft starts at login (both in the
// desktop app only), and stopping agentloft with every session, after a list of what stops.

import type { ProjectInfo, TabInfo, WhenAppQuits } from '@agentloft/sdk/protocol.gen.ts'
import type { Docked, Layout, Overlay } from '@agentloft/sdk/protocol.gen.ts'
import { bridge as appBridge, type Bridge } from '@agentloft/sdk/bridge.ts'
import { useEffect, useState } from 'react'
import { useApp, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { toast } from '../ui/toast.tsx'
import './keyboard.css'
import { TabRules } from './pages.tsx'
import { Group, Head, Row, Switch, useSet } from './parts.tsx'

type LoginItem = 'on' | 'off' | 'foreign'

/** Where a terminal sits when it is not a tab of the main area: there it may be out of sight, and still running. */
function placeOf(layout: Layout | undefined, terminal: number): string | null {
  if (!layout) return null
  const at = (ds: readonly (Docked | Overlay)[]) => ds.some((d) => 'terminal' in d && d.terminal === terminal)
  if (at(layout.overlays)) return 'overlay'
  if (at(layout.bottom)) return 'bottom panel'
  if (at(layout.right)) return 'right panel'
  return null
}

/** Every running terminal, by project, wherever it sits: what "Stop everything" ends. */
export function running(
  projects: readonly ProjectInfo[],
  tabs: Readonly<Record<string, readonly TabInfo[]>>,
  layouts: Readonly<Record<string, { layout: Layout }>>,
): { project: ProjectInfo; tabs: { tab: TabInfo; where: string | null }[] }[] {
  return projects.flatMap((project) => {
    const list = (tabs[project.id] ?? [])
      .filter((t) => t.state.kind === 'running')
      .map((tab) => ({ tab, where: placeOf(layouts[project.id]?.layout, tab.terminal) }))
    return list.length ? [{ project, tabs: list }] : []
  })
}

export function General({ app = appBridge }: { app?: Bridge | null }) {
  const { model, session } = useApp()
  const set = useSet()
  const s = model.settings
  const [login, setLogin] = useState<LoginItem | null>(null)
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    if (!app) return
    let live = true
    app.loginItem().then(
      (v) => live && setLogin(v),
      () => live && setLogin(null),
    )
    return () => {
      live = false
    }
  }, [app])
  if (!s) return null
  const groups = running(model.projects, model.tabs, model.layouts)
  const count = groups.reduce((n, g) => n + g.tabs.length, 0)
  const toggleLogin = (on: boolean) => {
    if (!app || login === 'foreign') return
    app.setLoginItem(on).then(
      (v) => {
        if (v === 'denied') toast('Nothing changed: the login item was not allowed.')
        else setLogin(v)
      },
      (e: unknown) => toast(`Not changed: ${why(e)}`, { error: true }),
    )
  }
  const stop = () => {
    setAsking(false)
    void session.call('daemon.stop', {}).catch((e: unknown) => toast(`Not stopped: ${why(e)}`, { error: true }))
  }
  return (
    <>
      <Head title="General" />
      <Group title="Sessions" desc="What happens to terminals and agents when the app is not open.">
        {app ? (
          <Row
            id="quit"
            label="When the app quits"
            help="Keep running: agents go on, and the next launch reconnects to them. Closing a window never stops anything."
          >
            <select id="quit" value={s.whenAppQuits} onChange={(e) => set({ key: 'whenAppQuits', value: e.target.value as WhenAppQuits })}>
              <option value="keep">Keep sessions running</option>
              <option value="stop">Stop all sessions</option>
            </select>
          </Row>
        ) : null}
        {app && login !== null ? (
          <Row id="login" label="Start when I log in" help={LOGIN_HELP[login]}>
            <Switch id="login" checked={login !== 'off'} disabled={login === 'foreign'} onChange={(e) => toggleLogin(e.target.checked)} />
          </Row>
        ) : null}
        <Row
          label="Stop agentloft and all sessions"
          help={
            count
              ? `${count === 1 ? '1 program is' : `${count} programs are`} running right now. They stop, and nothing resumes until you start agentloft again.`
              : 'Nothing is running right now. agentloft stops until you start it again.'
          }
        >
          <button type="button" className="al-danger" onClick={() => setAsking(true)}>
            Stop everything…
          </button>
        </Row>
      </Group>
      <TabRules s={s} />
      <Group title="Browser" desc="Pages you or an agent open: a web site, a file, or a server on this computer.">
        <Row label="Open pages in" help="An agent can say otherwise for one page (aloft browser open --tab).">
          <fieldset className="al-seg">
            <legend className="al-sr">Open pages in</legend>
            {(
              [
                ['panel', 'The right panel'],
                ['tab', 'A tab'],
                ['overlay', 'An overlay'],
              ] as const
            ).map(([v, l]) => (
              <label key={v}>
                <input type="radio" name="browser-place" checked={s.browserPlace === v} onChange={() => set({ key: 'browserPlace', value: v })} />
                {l}
              </label>
            ))}
          </fieldset>
        </Row>
        <Row id="browser-home" label="Home page" help="What a new page shows. Empty: nothing, until you type an address.">
          <input
            id="browser-home"
            type="text"
            placeholder="https:// or a file"
            spellCheck={false}
            defaultValue={s.browserHome}
            key={s.browserHome}
            onBlur={(e) => e.target.value.trim() !== s.browserHome && set({ key: 'browserHome', value: e.target.value.trim() })}
          />
        </Row>
      </Group>
      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Stop agentloft and all sessions?"
        width={480}
        foot={
          <>
            <button type="button" className="al-danger" onClick={stop}>
              Stop everything
            </button>
            <button type="button" data-autofocus onClick={() => setAsking(false)}>
              Keep running
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {count
            ? 'These stop now, those out of sight too. Shells close. Nothing resumes until you start agentloft again.'
            : 'Nothing is running. agentloft stops until you start it again.'}
        </p>
        {groups.map((g) => (
          <section key={g.project.id} className="stop-list" aria-label={g.project.name}>
            <h2>{g.project.name}</h2>
            <ul>
              {g.tabs.map(({ tab, where }) => (
                <li key={tab.terminal}>
                  {tab.title}
                  {where ? <span className="al-subtle"> · {where}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </Dialog>
    </>
  )
}

const LOGIN_HELP: Record<LoginItem, string> = {
  on: 'agentloft starts in the background at login, so your sessions are there whenever you open the app. Turning this off takes effect at the next login; it stops nothing now.',
  off: 'agentloft starts when you open the app, and keeps running after it closes until you log out.',
  foreign: 'Another login item, not made by this app, starts agentloft already. It is left as it is.',
}
