// The project dropdown at the start of the bar: the open projects, each with how many of its tabs need the person;
// then Rooms (when the project has any, ended ones too), Open a folder…, Open in a new window, Search all tabs…, Settings, and Close project (its sessions keep running).
// Picking a project switches this window to it in a browser; in the desktop app it opens in its own window, or brings
// that window to the front (a project open in another window says so). There the app's other daemons follow, each with
// what needs the person on it, and a window on another computer starts with that computer's name. On Linux the app's dropdown ends with Quit agentloft. A guest's is the
// project's name only.

import { appWindow, type AppWindow, type OpenWindow } from '@agentloft/sdk/bridge.ts'
import type { ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState } from 'react'
import { useApp, useWin, why } from '../context.ts'
import { runCommand } from '../keys.ts'
import { navigate } from '../router.ts'
import { useDaemons } from '../settings/daemons.ts'
import { Icon, Status } from '../ui/kit.tsx'
import { Menu, MenuItem, SubMenu } from '../ui/menu.tsx'
import { toast } from '../ui/toast.tsx'
import { projectColour } from './entries.ts'
import { needsYou, openProjects } from './tabs.ts'

/** The computer a window is on, when it is not this one. */
function Computer({ name }: { name: string }) {
  return (
    <span className="computer">
      <Icon name="server" />
      <span className="name">{name}</span>
    </span>
  )
}

/** The app's windows other than this one, by the project each shows; empty in a browser. */
function useOtherWindows(bridge: AppWindow | null): Map<string, number> {
  const [wins, setWins] = useState<OpenWindow[]>([])
  useEffect(() => {
    if (!bridge) return
    let live = true
    void bridge.windows().then((w) => live && setWins(w))
    const off = bridge.onWindows((w) => setWins(w))
    return () => {
      live = false
      off()
    }
  }, [bridge])
  return new Map(wins.flatMap((w) => (!w.here && w.project ? [[w.project, w.window] as const] : [])))
}

export function ProjectMenu({ bridge = appWindow, needs = needsYou }: { bridge?: AppWindow | null; needs?: (t: TabInfo) => boolean }) {
  const { model, session } = useApp()
  const { project, rooms, guest, ask, actions } = useWin()
  const elsewhere = useOtherWindows(bridge)
  const daemons = useDaemons(bridge) ?? []
  // A window on another computer has its name before the project's; one on this computer looks as it always did.
  const computer = daemons.find((d) => d.current && d.id !== 'here')?.name
  const farther = daemons.filter((d) => !d.current && d.state !== 'none')
  // With no project open, the owner's dropdown still opens a folder or Settings.
  if (!project && guest) return null
  const label = project ? (
    <>
      {computer ? <Computer name={computer} /> : null}
      <span className="pd" style={projectColour(project)} />
      <span className="name">{project.name}</span>
    </>
  ) : (
    <>
      {computer ? <Computer name={computer} /> : null}
      <span className="name">No project</span>
    </>
  )
  if (guest)
    return (
      <button type="button" className="proj" disabled aria-label={`Project: ${project?.name ?? ''}`}>
        {label}
      </button>
    )
  const open = openProjects(model)
  const needing = (p: ProjectInfo) => (model.tabs[p.id] ?? []).filter(needs).length
  const others = open.filter((p) => p.id !== project?.id).reduce((n, p) => n + needing(p), 0)
  const pick = (p: ProjectInfo) => actions.openProject(p.id)
  const close = (p: ProjectInfo) =>
    void session
      .call('project.update', { project: p.id, open: false })
      .then(() => {
        toast(`${p.name} closed: its sessions keep running`)
        // In the desktop app the project's windows close, or the last one moves on (main says so): a project is its window.
        if (!bridge) navigate({ page: 'main' })
      })
      .catch((e: unknown) => toast(why(e), { error: true }))

  return (
    <Menu
      label="Projects"
      className="proj-menu"
      trigger={(t) => (
        <button
          type="button"
          className="proj"
          aria-label={`Project: ${project?.name ?? 'none open'}${computer ? ` on ${computer}` : ''}${others ? `. ${others} in other projects need you` : ''}`}
          title={project?.folder ? `${project.name} · ${project.folder}` : undefined}
          {...t}
        >
          {label}
          {others ? (
            <span className="elsewhere" title={`${others} tab${others > 1 ? 's' : ''} in other projects need${others > 1 ? '' : 's'} you`}>
              <Status st="needs-you" label="needs you" />
              {others}
            </span>
          ) : null}
          <Icon name="chev" />
        </button>
      )}
    >
      <div className="al-menu-cap">{computer ? `Projects on ${computer}` : 'Projects'}</div>
      {open.map((p) => {
        const n = needing(p)
        const tabs = model.tabs[p.id]?.length ?? 0
        const win = elsewhere.get(p.id)
        return (
          <MenuItem key={p.id} role="menuitemradio" aria-checked={p.id === project?.id} onSelect={() => pick(p)}>
            <span className="pd" style={projectColour(p)} />
            <span className="al-lbl">{p.name}</span>
            <span className="al-hint">
              {win !== undefined ? (
                `in window ${win} ↗`
              ) : n ? (
                <>
                  <Status st="needs-you" label="needs you" /> {n} need{n > 1 ? '' : 's'} you
                </>
              ) : (
                `${tabs} tab${tabs === 1 ? '' : 's'}`
              )}
            </span>
          </MenuItem>
        )
      })}
      <hr />
      {rooms.size ? (
        <SubMenu label="Rooms" icon="room">
          {[...rooms.values()].map((r) => (
            <MenuItem key={r.id} onSelect={() => void actions.showRoom(r.id)}>
              <Icon name="room" />
              <span className="al-lbl">{r.title}</span>
              {r.ended ? <span className="al-hint">ended</span> : r.paused ? <span className="al-hint">paused</span> : null}
            </MenuItem>
          ))}
        </SubMenu>
      ) : null}
      <MenuItem onSelect={() => ask({ kind: 'openProject' })}>
        <Icon name="folder" />
        <span className="al-lbl">Open a folder…</span>
      </MenuItem>
      {project ? (
        <MenuItem onSelect={() => actions.openProject(project.id, true)}>
          <Icon name="window" />
          <span className="al-lbl">Open in a new window</span>
        </MenuItem>
      ) : null}
      <MenuItem onSelect={() => ask({ kind: 'find' })}>
        <Icon name="search" />
        <span className="al-lbl">Search all tabs…</span>
      </MenuItem>
      {guest ? null : (
        <MenuItem onSelect={() => runCommand('palette')} command="palette">
          <Icon name="list" />
          <span className="al-lbl">Command palette…</span>
        </MenuItem>
      )}
      {farther.length ? (
        <>
          <hr />
          <div className="al-menu-cap">Other computers</div>
          {farther.map((d) => (
            <MenuItem key={d.id} onSelect={() => void bridge?.openDaemon?.(d.id).catch((e: unknown) => toast(why(e), { error: true }))}>
              <Icon name={d.id === 'here' ? 'window' : 'server'} />
              <span className="al-lbl">{d.name}</span>
              <span className="al-hint">
                {d.state === 'away' ? (
                  'not answering'
                ) : d.state === 'notAllowed' ? (
                  'not allowed'
                ) : d.state === 'asks' ? (
                  'sign in again'
                ) : d.needs ? (
                  <>
                    <Status st="needs-you" label="needs you" /> {d.needs} need{d.needs > 1 ? '' : 's'} you
                  </>
                ) : null}
              </span>
            </MenuItem>
          ))}
          <hr />
        </>
      ) : null}
      <MenuItem onSelect={() => navigate({ page: 'settings' })}>
        <Icon name="gear" />
        <span className="al-lbl">Settings</span>
      </MenuItem>
      {project ? (
        <>
          <hr />
          <MenuItem danger onSelect={() => close(project)}>
            <Icon name="close" />
            <span className="al-lbl">Close project</span>
            <span className="al-hint">sessions keep running</span>
          </MenuItem>
        </>
      ) : null}
      {bridge?.platform === 'linux' ? (
        <>
          <hr />
          <MenuItem onSelect={() => void bridge.quit()}>
            <Icon name="power" />
            <span className="al-lbl">Quit agentloft</span>
          </MenuItem>
        </>
      ) : null}
    </Menu>
  )
}
