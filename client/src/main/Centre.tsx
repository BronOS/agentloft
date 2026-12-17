// The centre card: the shown tab's header and its terminal, or what to do when there is none.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp, useHere, useWin } from '../context.ts'
import { focusTerminal, TerminalView } from '../terminal/TerminalView.tsx'
import { Icon, KindMark, Notice, SecondsUntil, Status } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { commandLine } from './argv.ts'
import { refusalWords } from './actions.ts'
import { TitleEditor } from './rename.tsx'
import { tabStatus } from './tabs.ts'

export function Centre() {
  const { session, model, look } = useApp()
  const { project, guest, actions, ask } = useWin()
  const { tab } = useHere()
  const view = useSyncExternalStore(session.subscribe, session.getView)
  /** The shown tab's title being renamed in its header. */
  const [editing, setEditing] = useState<number | null>(null)
  const st = tab ? tabStatus(tab) : null
  const close = (t: TabInfo) => actions.close([t.terminal])
  const renamed = () => {
    setEditing(null)
    if (tab) focusTerminal(tab.terminal)
  }

  return (
    <main className="card centre" aria-label={tab ? tab.title : 'Terminal'}>
      {view.status.kind === 'reconnecting' ? (
        <div className="reconnecting">
          <Notice
            tone="warn"
            title="Reconnecting to agentloft…"
            actions={[{ label: 'Try now', primary: true, onClick: () => session.retryNow() }]}
          >
            {guest ? '' : 'Typing is paused until it is back: keys typed now are not sent. '}The next try is in{' '}
            <SecondsUntil key={view.status.at} at={view.status.at} /> s.
          </Notice>
        </div>
      ) : null}
      {!project ? (
        <div className="al-empty">
          <b>No project open</b>
          <span>{guest ? 'Nothing is shared with you right now.' : 'Open a folder to start.'}</span>
          {guest ? null : (
            <button type="button" className="al-primary" onClick={() => ask({ kind: 'openProject' })}>
              Open a project
            </button>
          )}
        </div>
      ) : !tab ? (
        <div className="al-empty">
          <b>No tabs in this project</b>
          <span>{guest ? 'The host has not shared a tab yet.' : 'Start a shell or a command.'}</span>
          {guest ? null : (
            <button type="button" className="al-primary" onClick={() => void actions.open({ kind: 'shell' })}>
              New shell
            </button>
          )}
        </div>
      ) : (
        <div className="ch">
          {st ? <Status st={st.st} label={st.label} /> : null}
          <KindMark kind={tab.kind} />
          {editing === tab.terminal ? (
            <TitleEditor tab={tab} onDone={renamed} />
          ) : (
            <span className="title" onDoubleClick={guest ? undefined : () => setEditing(tab.terminal)}>
              {tab.title}
            </span>
          )}
          <span className="meta">{tab.argv ? commandLine(tab.argv) : tab.kind}</span>
          <span className="sp" />
          {guest ? null : (
            <TabActions
              tab={tab}
              onRename={() => ask({ kind: 'rename', item: { kind: 'terminal', terminal: tab.terminal } })}
              onClose={() => close(tab)}
            />
          )}
        </div>
      )}
      <TerminalViewSlot hidden={!tab}>
        <TerminalView
          session={session}
          tab={tab}
          owner={!guest}
          look={look}
          settings={model.settings}
          folder={project?.folder ?? null}
          active
          {...(guest ? {} : { onClose: close })}
        />
      </TerminalViewSlot>
    </main>
  )
}

/** The terminal view stays mounted while no tab is shown, so the one xterm.js view and its WebGL context live on. */
function TerminalViewSlot({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div className="slot" hidden={hidden}>
      {children}
    </div>
  )
}

function TabActions({ tab, onRename, onClose }: { tab: TabInfo; onRename: () => void; onClose: () => void }) {
  return (
    <Menu
      label="Tab actions"
      where="end"
      trigger={(t) => (
        <button type="button" className="al-ghost al-icon al-small" aria-label="Tab actions" {...t}>
          <Icon name="dots" />
        </button>
      )}
    >
      <TabMenuItems tab={tab} onRename={onRename} onClose={onClose} />
    </Menu>
  )
}

/** A tab's actions: in its … menu in the header, and in the menu a right click on its row opens. */
export function TabMenuItems({ tab, onRename, onClose }: { tab: TabInfo; onRename: () => void; onClose: () => void }) {
  const { session } = useApp()
  const { notice } = useWin()
  return (
    <>
      <MenuItem onSelect={onRename}>
        <Icon name="pen" />
        <span className="al-lbl">Rename…</span>
      </MenuItem>
      <MenuItem onSelect={() => void session.call('terminal.fit', { terminal: tab.terminal }).catch((e: unknown) => notice(refusalWords(e), { error: true }))}>
        <Icon name="fit" />
        <span className="al-lbl">Fit to this screen</span>
      </MenuItem>
      <hr />
      <MenuItem danger onSelect={onClose}>
        <Icon name="close" />
        <span className="al-lbl">Close tab</span>
      </MenuItem>
    </>
  )
}
