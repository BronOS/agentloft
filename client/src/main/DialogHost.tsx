// The window's one dialog host: the dialog a part of the window asked for (`ask`), one at a time. A page holds one
// window, so the dialog asked for is the page's, as the toasts are.

import type { Layout, ProjectId, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import { refusalWords } from './actions.ts'
import { useApp, useHere, useWin, type Ask } from '../context.ts'
import type { Held } from '../files/FileBar.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { lazyDialog } from '../ui/lazyDialog.tsx'
import { PluginButtonsMenu } from '../plugins/ActionButtons.tsx'
import { CloseUnsaved, focusPage } from '../plugins/ViewHost.tsx'
import { filesOf, topOfFile, topOfView } from '@agentloft/sdk/layout.ts'
import { Palette } from '../plugins/Palette.tsx'
import { busyName, closeOneTab, CloseTab, CommandDialog, Finder, RenameDialog, useInShells, type Hit } from './dialogs.tsx'
import { Switcher } from './Switcher.tsx'
import { lineName } from './argv.ts'
import { giveBack } from './covered.ts'
import { isLone } from './tabs.ts'

const OpenWith = lazyDialog(() => import('../files/OpenWith.tsx').then((m) => m.default))
const OpenProject = lazyDialog(() => import('./OpenProject.tsx').then((m) => m.OpenProject))
const CloseRoom = lazyDialog(() => import('../rooms/CloseRoom.tsx').then((m) => m.CloseRoom))
const TrashQuestion = lazyDialog(() => import('../files/Trash.tsx').then((m) => m.TrashQuestion))
const InviteDialog = lazyDialog(() => import('../settings/InviteDialog.tsx').then((m) => m.InviteDialog))

let current: Ask | null = null
const listeners = new Set<() => void>()
const set = (a: Ask | null) => {
  const was = current
  current = a
  if (was?.kind === 'trash') was.answer(false)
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

/** The same for a question about the Trash: the call that asked is over. */
export function endTrashQuestion(ask: number): void {
  if (current?.kind === 'trash' && current.ask.ask === ask) done()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function DialogHost() {
  const asked = useSyncExternalStore(subscribe, () => current)
  const { model, session } = useApp()
  const { project, tabs, files, rooms, guest, actions, layout, notice, panelStore } = useWin()
  const here = useHere()
  const [justOpened, setJustOpened] = useState<string[]>([])
  /** Loaded when it is first asked for, then kept: a path half typed is there when it opens again. */
  const [opensProjects, setOpensProjects] = useState(false)
  if (asked?.kind === 'openProject' && !opensProjects) setOpensProjects(true)
  /** The same. */
  const [closesRooms, setClosesRooms] = useState(false)
  if ((asked?.kind === 'closeRoom' || asked?.kind === 'endRoom') && !closesRooms) setClosesRooms(true)
  /** A dialog that asked about the terminal on screen gives the keys back to it, not to the row or button that asked. */
  const back = () => {
    done()
    if (here.tab) giveBack(panelStore, here.tab.terminal)
  }
  const renaming = asked?.kind === 'rename' && asked.item.kind === 'terminal' ? (tabs.get(asked.item.terminal) ?? null) : null
  const closing = asked?.kind === 'close' ? asked.terminals.flatMap((t) => tabs.get(t) ?? []) : []
  const closingOne = closing.length === 1 ? closing[0]! : null
  const inShells = useInShells(closing)
  /** The projects Share was asked for. Each has a dialog of its own, loaded when first asked for, then kept: a link still
   * being made when it closes is there when it opens again, and never under another project's name. */
  const [sharing, setSharing] = useState<readonly ProjectId[]>([])
  if (asked?.kind === 'share' && project && !sharing.includes(project.id)) setSharing([...sharing, project.id])
  // Ended or deleted meanwhile, elsewhere: nothing left to ask.
  const closingRoom = asked?.kind === 'closeRoom' || asked?.kind === 'endRoom' ? rooms.get(asked.room) : undefined
  const opening = asked?.kind === 'openWith' ? asked.file : null
  // A preview that went on to another file takes the question away.
  const pane = opening && 'id' in opening ? files.get(opening.id) : undefined
  const ran = opening && 'terminal' in opening ? tabs.get(opening.terminal) : undefined
  const trash = asked?.kind === 'trash' ? asked : null
  const [trashes, setTrashes] = useState(false)
  if (trash && !trashes) setTrashes(true)
  const answerTrash = (yes: boolean) => {
    trash?.answer(yes)
    if (trash) endTrashQuestion(trash.ask.ask)
  }
  const trashBy = model.plugins?.find((p) => p.id === trash?.ask.plugin)
  const openWith = opening && 'path' in opening ? opening : opening && 'id' in opening ? (pane?.generation === opening.generation ? pane : null) : ran?.file ? { project: ran.project, path: ran.file.path } : null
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
          {opensProjects ? (
            <Suspense fallback={null}>
              <OpenProject
                open={asked?.kind === 'openProject'}
                onClose={done}
                justOpened={justOpened}
                onOpened={(p) => {
                  if (p.folder) setJustOpened((j) => [p.folder!, ...j.filter((f) => f !== p.folder)])
                  actions.openProject(p.id)
                }}
              />
            </Suspense>
          ) : null}
          <CommandDialog
            open={asked?.kind === 'command'}
            onClose={done}
            onRun={(line) => {
              const title = lineName(line)
              const side = asked?.kind === 'command' ? asked.side : undefined
              if (side) void actions.openIn(side, { kind: 'line', line }, title)
              else void actions.open({ kind: 'line', line }, { title })
            }}
          />
          <RenameDialog tab={renaming} onClose={back} />
          <CloseTab
            what={closingOne ? closeOneTab(closingOne, inShells.get(closingOne.terminal)) : null}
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
            }}
          />
          {openWith ? (
            <Suspense fallback={null}>
              <OpenWith key={JSON.stringify(opening)} f={openWith} held={pane ? heldIn(layout, pane.id) : 'tab'} onClose={done} />
            </Suspense>
          ) : null}
          {trashes ? (
            <Suspense fallback={null}>
              <TrashQuestion
                open={trash !== null}
                ask={trash?.ask ?? null}
                project={trash?.ask.project && trash.ask.project !== project?.id ? (model.projects.find((p) => p.id === trash.ask.project)?.name ?? '') : null}
                by={trashBy?.source.kind === 'bundled' ? null : (trashBy?.name ?? trash?.ask.plugin ?? null)}
                onClose={() => answerTrash(false)}
                onYes={() => answerTrash(true)}
              />
            </Suspense>
          ) : null}
          {closesRooms ? (
            <Suspense fallback={null}>
              <CloseRoom
                open={closingRoom !== undefined && !closingRoom.ended}
                room={closingRoom && !closingRoom.ended ? closingRoom : null}
                onClose={done}
                onHide={(r) => {
                  back()
                  actions.hideRoom(r)
                }}
                hides={asked?.kind === 'closeRoom'}
                onEnd={(r, close) => {
                  back()
                  actions.endRoom(r, { hide: asked?.kind === 'closeRoom', close })
                }}
              />
            </Suspense>
          ) : null}
          <CloseMany
            tabs={closing.length > 1 ? closing : null}
            inShells={inShells}
            onCancel={back}
            onClose={(ts) => {
              done()
              actions.close(
                ts.map((t) => t.terminal),
                { asked: true },
              )
            }}
          />
          {model.projects
            .filter((p) => sharing.includes(p.id))
            .map((p) => (
              <Suspense key={p.id} fallback={null}>
                <InviteDialog project={p} tabs={model.tabs[p.id] ?? []} open={asked?.kind === 'share' && p.id === project?.id} onClose={done} />
              </Suspense>
            ))}
        </>
      )}
    </>
  )
}

/** How the layout holds an open file. */
function heldIn(l: Layout, file: number): Held {
  const top = topOfFile(l, file)
  if (top) return isLone(top) ? 'tab' : 'cell'
  return l.overlays.some((o) => filesOf(o).includes(file)) ? 'over' : 'panel'
}

/** Asked before closing several tabs at once (a group or a split): every one is named, the running commands said so. */
const busy = (t: TabInfo) => t.kind === 'command' && t.state.kind === 'running'

function CloseMany({ tabs, inShells, onCancel, onClose }: { tabs: TabInfo[] | null; inShells: ReadonlyMap<number, string>; onCancel: () => void; onClose: (tabs: TabInfo[]) => void }) {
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
            {inShells.has(t.terminal) ? busyName(t, inShells) : t.title}
            {busy(t) || inShells.has(t.terminal) ? ': still running, closing ends it' : ''}
          </li>
        ))}
      </ul>
    </Dialog>
  )
}
