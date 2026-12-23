// The window's one dialog host: the dialog a part of the window asked for (`ask`), one at a time. A page holds one
// window, so the dialog asked for is the page's, as the toasts are.

import type { RoomInfo, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import { refusalWords } from './actions.ts'
import { useApp, useHere, useWin, type Ask } from '../context.ts'
import { InviteDialog } from '../settings/InviteDialog.tsx'
import { focusTerminal } from '../terminal/TerminalView.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { PluginButtonsMenu } from '../plugins/ActionButtons.tsx'
import { CloseUnsaved, focusPage } from '../plugins/ViewHost.tsx'
import { topOfView } from '@agentloft/sdk/layout.ts'
import { Palette } from '../plugins/Palette.tsx'
import { closeOneTab, CloseTab, CommandDialog, Finder, OpenProject, RenameDialog, type Hit } from './dialogs.tsx'
import { Switcher } from './Switcher.tsx'
import { programName } from './tabs.ts'

let current: Ask | null = null
const listeners = new Set<() => void>()
const set = (a: Ask | null) => {
  current = a
  for (const l of listeners) l()
}

/** Opens a dialog of the window's own, in place of any other. */
export function askDialog(a: Ask): void {
  set(a)
}

const done = () => set(null)

/** The daemon says a question about closing a view ended (answered in any window, timed out, or the close stopped):
 * it goes from here if this window shows that one. */
export function endCloseQuestion(placement: number, ask: number): void {
  if (current?.kind === 'closeView' && current.placement === placement && current.ask === ask) done()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function DialogHost() {
  const asked = useSyncExternalStore(subscribe, () => current)
  const { model, session } = useApp()
  const { project, tabs, rooms, guest, actions, layout, notice } = useWin()
  const here = useHere()
  const [justOpened, setJustOpened] = useState<string[]>([])
  /** A dialog that asked about the terminal on screen gives the keys back to it, not to the row or button that asked. */
  const back = () => {
    done()
    if (here.tab) focusTerminal(here.tab.terminal)
  }
  const renaming = asked?.kind === 'rename' && asked.item.kind === 'terminal' ? (tabs.get(asked.item.terminal) ?? null) : null
  const closing = asked?.kind === 'close' ? asked.terminals.flatMap((t) => tabs.get(t) ?? []) : []
  const list = project ? (model.tabs[project.id] ?? []) : []
  const closingOne = closing.length === 1 ? closing[0]! : null
  const closingView = asked?.kind === 'closeViewAsk' ? (model.views[asked.placement] ?? null) : null
  // Ended or deleted meanwhile, elsewhere: nothing left to ask.
  const closingRoom = asked?.kind === 'closeRoom' ? rooms.get(asked.room) : undefined
  // A question about a view that is gone, or saved meanwhile, has nothing left to ask.
  const closeAsked = asked?.kind === 'closeView' ? asked : null
  const unsaved = closeAsked ? model.views[closeAsked.placement]?.dirty === true : false
  useEffect(() => {
    if (closeAsked && !unsaved) endCloseQuestion(closeAsked.placement, closeAsked.ask)
  }, [closeAsked, unsaved])

  return (
    <>
      <Finder open={asked?.kind === 'find'} onClose={done} onPick={(h: Hit) => actions.showTab(h.project.id, h.tab.terminal)} />
      <Switcher open={asked?.kind === 'switcher'} onClose={done} />
      <Palette open={asked?.kind === 'palette'} onClose={done} rows={asked?.kind === 'palette' ? asked.rows : []} />
      <CloseUnsaved
        asked={closeAsked && unsaved ? closeAsked : null}
        view={closeAsked ? model.views[closeAsked.placement] : undefined}
        onAnswer={(close) => {
          if (asked?.kind !== 'closeView') return
          const title = model.views[asked.placement]?.title || 'the view'
          // Refused: the daemon stopped waiting for this answer (its time ran out, or the close ended), so nothing closed.
          void session.call('view.answerClose', { placement: asked.placement, ask: asked.ask, close }).catch((e: unknown) => {
            if (!close) return
            const ended = e instanceof ProtocolError && e.code === 'refused'
            notice(ended ? `That question had already ended, so ${title} was kept. Close it again to be asked again.` : `${title} was not closed. ${refusalWords(e)}`, { error: true })
          })
          done()
          // Go back to it: shown (when it is a tab of the row), with the keys in its page.
          if (!close) {
            if (project && topOfView(layout, asked.placement)) here.pick(project.id, { view: asked.placement })
            focusPage(asked.placement)
          }
        }}
      />
      {asked?.kind === 'pluginButtons' ? (
        <PluginButtonsMenu terminal={asked.terminal} title={tabs.get(asked.terminal)?.title ?? 'this terminal'} onClose={done} />
      ) : null}
      {guest ? null : (
        <>
          <OpenProject
            open={asked?.kind === 'openProject'}
            onClose={done}
            justOpened={justOpened}
            onOpened={(p) => {
              if (p.folder) setJustOpened((j) => [p.folder!, ...j.filter((f) => f !== p.folder)])
              actions.openProject(p.id)
            }}
          />
          <CommandDialog
            open={asked?.kind === 'command'}
            onClose={done}
            onRun={(argv) => void actions.open({ kind: 'command', argv }, { title: programName(argv) })}
          />
          <RenameDialog tab={renaming} onClose={back} />
          <CloseTab
            what={closingOne ? closeOneTab(closingOne) : closingView ? { title: closingView.title || closingView.pluginName, row: <ViewRow view={closingView} />, stops: null } : null}
            onCancel={back}
            onClose={(never) => {
              done()
              // Not asking again is this project's own value from now on; the tab closes either way.
              if (never && project) {
                const name = project.name
                session
                  .call('project.update', { project: project.id, askBeforeClose: 'never' })
                  .catch((e: unknown) => notice(`${name} still asks before closing a tab. ${refusalWords(e)}`, { error: true }))
              }
              if (closingOne) actions.close([closingOne.terminal], { asked: true })
              else if (closingView) actions.closeView(closingView.placement, { asked: true })
            }}
          />
          <CloseRoom
            room={closingRoom && !closingRoom.ended ? closingRoom : null}
            onCancel={done}
            onHide={(r) => {
              back()
              actions.hideRoom(r)
            }}
            onEnd={(r) => {
              back()
              actions.endRoom(r)
            }}
          />
          <CloseMany
            tabs={closing.length > 1 ? closing : null}
            onCancel={back}
            onClose={(ts) => {
              done()
              actions.close(
                ts.map((t) => t.terminal),
                { asked: true },
              )
            }}
          />
          {project ? <InviteDialog project={project} tabs={list} open={asked?.kind === 'share'} onClose={done} /> : null}
        </>
      )}
    </>
  )
}

/** A room's ✕: ending cannot be undone and hiding loses nothing, so Hide has the focus. */
function CloseRoom({ room, onCancel, onHide, onEnd }: { room: RoomInfo | null; onCancel: () => void; onHide: (room: number) => void; onEnd: (room: number) => void }) {
  const n = room?.members.length ?? 0
  return (
    <Dialog
      open={room !== null}
      onClose={onCancel}
      title={`Close the room “${room?.title ?? ''}”?`}
      width={460}
      foot={
        <>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" data-autofocus onClick={() => room && onHide(room.id)}>
            Hide
          </button>
          <button type="button" className="al-danger" onClick={() => room && onEnd(room.id)}>
            End the room
          </button>
        </>
      }
    >
      <p style={{ margin: '0 0 8px' }}>
        <b>End it:</b> {n === 0 ? 'nobody can join it any more' : `${n === 1 ? 'its agent keeps its tab but can’t' : `its ${n} agents keep their tabs but can’t`} send messages here any more`}. You can still read the room. This can’t be undone.
      </p>
      <p style={{ margin: 0 }}>
        <b>Hide it:</b> the room goes on, and you can open it again.
      </p>
    </Dialog>
  )
}

/** Asked before closing several tabs at once (a group or a split): every one is named, the running commands said so. */
const busy = (t: TabInfo) => t.kind === 'command' && t.state.kind === 'running'

function CloseMany({ tabs, onCancel, onClose }: { tabs: TabInfo[] | null; onCancel: () => void; onClose: (tabs: TabInfo[]) => void }) {
  return (
    <Dialog
      open={tabs !== null}
      onClose={onCancel}
      title={`Close ${tabs?.length ?? 0} tabs?`}
      width={420}
      foot={
        <>
          <button type="button" data-autofocus onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="al-primary al-danger" onClick={() => tabs && onClose(tabs)}>
            Close all
          </button>
        </>
      }
    >
      <ul style={{ margin: 0, paddingInlineStart: 18 }}>
        {(tabs ?? []).map((t) => (
          <li key={t.terminal}>
            {t.title}
            {busy(t) ? ': still running, closing ends it' : ''}
          </li>
        ))}
      </ul>
    </Dialog>
  )
}

/** A plugin view in the close question: its title, and the plugin it comes from. */
function ViewRow({ view }: { view: ViewInfo }) {
  return (
    <>
      {view.title || view.pluginName}
      <span className="m">{view.pluginName}</span>
    </>
  )
}
