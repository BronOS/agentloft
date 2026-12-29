// A room as the person sees it, in the right panel, a tab, a split or an overlay: its members with their status and
// what waits for each, and the messages or the documents. The person reads and holds the brakes (pause, remove, end,
// deliver); they never write here. Agents' text is drawn as plain text.

import type { AgentStatus, Methods, RoomDoc, RoomInfo, RoomMember, RoomMessage, RoomParty } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useApp, useHere, useShownTab, useWin, why } from '../context.ts'
import { hideOverlays } from '../main/Overlays.tsx'
import { RoomItems } from '../main/TabMenu.tsx'
import { tabStatus } from '../main/tabs.ts'
import { navigate } from '../router.ts'
import { Dialog } from '../ui/dialog.tsx'
import { AgentMark, Icon, Notice, Status } from '../ui/kit.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'
import { docGroups, pauseWords, roomName, waitWords } from './names.ts'
import { useLog } from './useLog.ts'
import './rooms.css'

/** The room that holds the keys now. */
export function roomWithKeys(): number | null {
  const r = document.activeElement?.closest<HTMLElement>('.room[data-room]')?.dataset.room
  return r === undefined ? null : Number(r)
}

/** Gives a room the keys, as the person's act here: they scroll what it shows. */
export function focusRoom(room: number): void {
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.room[data-room="${room}"] [role="tabpanel"]`)?.focus()))
}

/** The header of a room that has no tab of its own to name it: a split's pane, an overlay. */
export function RoomHeader({ room, titleId, extra, onClose }: { room: number; titleId?: string | undefined; extra?: ReactNode; onClose?: () => void }): ReactNode {
  const { rooms, actions } = useWin()
  const name = roomName(rooms.get(room))
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a header line of buttons, not a form's fieldset
    <div className="fh" role="group" aria-label={titleId ? undefined : name} aria-labelledby={titleId}>
      <Icon name="room" />
      <span className="t" id={titleId}>
        {name}
      </span>
      <span className="sp" />
      {extra}
      <button
        type="button"
        className="fx"
        aria-label={`Close ${name}`}
        title="Close the room: asks first"
        onClick={() => {
          onClose?.()
          actions.closeRoom(room)
        }}
      >
        <Icon name="close" />
      </button>
    </div>
  )
}

type Asking = { kind: 'remove'; member: RoomMember } | { kind: 'delete' }

/** Calls a room's method, saying what went wrong. */
function useCall() {
  const { session } = useApp()
  const { notice } = useWin()
  return <M extends 'room.pause' | 'room.resume' | 'room.deliver' | 'room.auto' | 'room.remove' | 'room.delete'>(
    method: M,
    params: Methods[M]['params'],
    done?: string,
  ) => {
    session.call(method, params).then(
      () => done && notice(done),
      (e: unknown) => notice(`That did not work: ${why(e)}`, { error: true }),
    )
  }
}

/** A room's Pause and its menu: beside its name, wherever that is. `items`: where it may go from there, when its place
 * has more to say than a room's own menu does. */
export function RoomActions({ room: id, items }: { room: number; items?: ReactNode }): ReactNode {
  const { rooms, ask } = useWin()
  const call = useCall()
  const [asking, setAsking] = useState<Asking | null>(null)
  const room = rooms.get(id)
  if (!room) return null
  return (
    <>
      {room.ended || room.paused ? null : (
        <button type="button" className="al-small" onClick={() => call('room.pause', { room: id })}>
          Pause
        </button>
      )}
      <Menu
        label={`${room.title}: more`}
        where="end"
        trigger={(t) => (
          <button type="button" className="al-ghost al-icon al-small" aria-label={`${room.title}: more`} title="More" {...t}>
            <Icon name="dots" />
          </button>
        )}
      >
        {items ?? <RoomItems room={id} close={false} />}
        <hr />
        {room.ended ? (
          <MenuItem danger onSelect={() => setAsking({ kind: 'delete' })}>
            <Icon name="trash" />
            <span className="al-lbl">Delete this room…</span>
          </MenuItem>
        ) : (
          <MenuItem danger onSelect={() => ask({ kind: 'endRoom', room: id })}>
            <Icon name="power" />
            <span className="al-lbl">End this room…</span>
          </MenuItem>
        )}
      </Menu>
      <Ask room={room} asking={asking} onClose={() => setAsking(null)} call={call} />
    </>
  )
}

/** `titled`: with its name; a header above it says it otherwise. `head`: false in a side panel, whose own header names the
 * room and holds its buttons. */
export function RoomPane({ room: id, titled = true, head = true }: { room: number; titled?: boolean; head?: boolean }): ReactNode {
  const { model } = useApp()
  const { rooms } = useWin()
  const call = useCall()
  const [show, setShow] = useState<'log' | 'docs'>('log')
  const [asking, setAsking] = useState<Asking | null>(null)
  const room = rooms.get(id)
  if (!room) return <div className="room" data-room={id} />
  const paused = room.paused ? pauseWords(room.paused, model.settings?.roomPauseAfter ?? null) : null
  const tab = (key: 'log' | 'docs', label: string) => (
    <button type="button" role="tab" id={`room-${id}-${key}`} aria-controls={`room-${id}-panel`} aria-selected={show === key} tabIndex={show === key ? 0 : -1} onClick={() => setShow(key)}>
      {label}
    </button>
  )
  const onTabKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = show === 'log' ? 'docs' : 'log'
    setShow(next)
    document.getElementById(`room-${id}-${next}`)?.focus()
  }
  return (
    <section className="room" data-room={id} aria-label={`Room ${room.title}`}>
      {head ? (
        <div className="rhead">
          {titled ? <h2>{room.title}</h2> : <span className="sp" />}
          <RoomActions room={id} />
        </div>
      ) : null}
      {room.ended ? (
        <div className="why">
          <Notice tone="off" title="This room has ended" quiet>
            You can still read it.
          </Notice>
        </div>
      ) : paused ? (
        <div className="why">
          <Notice
            tone="warn"
            icon="info"
            title={paused.title}
            actions={[
              { label: 'Resume', primary: true, onClick: () => call('room.resume', { room: id }) },
              ...(room.paused === 'limit' ? [{ label: 'Change the limit', ghost: true, onClick: () => navigate({ page: 'settings', section: 'rooms' }) }] : []),
            ]}
          >
            {paused.text}
          </Notice>
        </div>
      ) : null}
      {room.members.length ? (
        <ul className="al-list rmembers" aria-label="Members">
          {room.members.map((m) => (
            <Member key={m.terminal} room={room} m={m} call={call} onRemove={() => setAsking({ kind: 'remove', member: m })} />
          ))}
        </ul>
      ) : null}
      {/* oxlint-disable-next-line jsx-a11y/interactive-supports-focus -- its tabs take the focus */}
      <div className="al-tabs rtabs" role="tablist" aria-label="What to show" onKeyDown={onTabKey}>
        {tab('log', 'Messages')}
        {tab('docs', 'Documents')}
      </div>
      {show === 'log' ? <Messages room={room} /> : <Documents room={room} />}
      <Ask room={room} asking={asking} onClose={() => setAsking(null)} call={call} />
    </section>
  )
}

type Call = (method: 'room.deliver' | 'room.auto' | 'room.remove' | 'room.delete', params: never, done?: string) => void

function Member({ room, m, call, onRemove }: { room: RoomInfo; m: RoomMember; call: Call; onRemove: () => void }): ReactNode {
  const { tabs, project, layout } = useWin()
  const { pick } = useHere()
  const shown = useShownTab() === m.terminal
  const tab = tabs.get(m.terminal)
  const st = tab ? tabStatus(tab) : null
  const wait = waitWords(m, room.paused !== undefined, tab?.agent?.status as AgentStatus | undefined)
  const deliver = () => call('room.deliver', { room: room.id, terminal: m.terminal } as never)
  const canDeliver = m.unread > 0 && !room.paused
  const goTo = () => {
    if (!project) return
    // Shown over the tabs, the room would cover the one asked for.
    if (layout.overlays.some((o) => 'room' in o && o.room === room.id)) hideOverlays()
    pick(project.id, m.terminal)
  }
  return (
    <li className="al-row">
      {st ? <Status st={st.st} label={st.label} /> : null}
      {tab?.agent ? <AgentMark glyph={tab.agent.mark} /> : null}
      <button type="button" className="al-row-main rgo" aria-current={shown || undefined} title="Go to its tab" onClick={goTo}>
        <span className="al-row-title">
          {m.name}
          {m.coordinator ? <small>coordinator</small> : null}
        </span>
        {wait ? <span className="al-row-meta">{wait}</span> : null}
      </button>
      <div className="al-row-actions">
        {canDeliver && m.wait ? (
          <button type="button" className="al-small" onClick={deliver}>
            Deliver now
          </button>
        ) : null}
        <Menu
          label={m.name}
          where="end"
          trigger={(t) => (
            <button type="button" className="al-ghost al-icon al-small" aria-label={`${m.name}: more`} title={`${m.name}: more`} {...t}>
              <Icon name="dots" />
            </button>
          )}
        >
          {canDeliver ? (
            <MenuItem onSelect={deliver}>
              <Icon name="send" />
              <span className="al-lbl">Deliver now</span>
            </MenuItem>
          ) : null}
          <MenuItem role="menuitemcheckbox" aria-checked={m.auto} onSelect={() => call('room.auto', { room: room.id, terminal: m.terminal, on: !m.auto } as never)}>
            <Icon name={m.auto ? 'check' : 'bell'} />
            <span className="al-lbl">Deliver automatically</span>
          </MenuItem>
          <hr />
          <MenuItem danger onSelect={onRemove}>
            <Icon name="close" />
            <span className="al-lbl">Remove from the room…</span>
          </MenuItem>
        </Menu>
      </div>
    </li>
  )
}

/** The question before what cannot be undone. */
function Ask({ room, asking, onClose, call }: { room: RoomInfo; asking: Asking | null; onClose: () => void; call: Call }): ReactNode {
  const words = !asking
    ? null
    : asking.kind === 'remove'
      ? {
          title: `Remove ${asking.member.name} from the room?`,
          text: 'Its tab stays open and keeps working. Its unread messages are dropped, and it can’t send or read here any more.',
          yes: 'Remove',
          run: () => call('room.remove', { room: room.id, terminal: asking.member.terminal } as never, `${asking.member.name} removed`),
        }
      : {
            title: `Delete “${room.title}”?`,
            text: 'Its messages and documents are deleted for good.',
            yes: 'Delete',
            run: () => call('room.delete', { room: room.id } as never, 'Room deleted'),
          }
  return (
    <Dialog
      open={words !== null}
      onClose={onClose}
      title={words?.title ?? ''}
      width={440}
      foot={
        <>
          <button type="button" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="al-danger"
            onClick={() => {
              onClose()
              words?.run()
            }}
          >
            {words?.yes}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{words?.text}</p>
    </Dialog>
  )
}

function party(p: RoomParty, plugin: string): string {
  return p.kind === 'member' ? p.name : p.kind === 'all' ? 'everyone' : p.kind === 'plugin' ? plugin : 'agentloft'
}

function When({ at }: { at: number }): ReactNode {
  const d = new Date(at)
  return (
    <time dateTime={d.toISOString()} title={d.toLocaleString()}>
      {d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
    </time>
  )
}

/** How near the end counts as at the end, in pixels. */
const NEAR = 24

function Messages({ room }: { room: RoomInfo }): ReactNode {
  const { model } = useApp()
  const { messages, older, error, loadOlder } = useLog(room.id, room.last)
  const list = useRef<HTMLDivElement>(null)
  /** The end is in sight: a new message keeps it there. Else what the person reads stays where it is. */
  const atEnd = useRef(true)
  const was = useRef({ first: 0, height: 0 })
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const first = messages?.[0]?.seq ?? 0
    if (atEnd.current) el.scrollTop = el.scrollHeight
    // Older ones came above.
    else if (was.current.first > first) el.scrollTop += el.scrollHeight - was.current.height
    was.current = { first, height: el.scrollHeight }
  }, [messages])
  const plugin = model.plugins?.find((p) => p.id === room.plugin)?.name ?? room.plugin
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroller takes the keys that scroll it
    <div
      className="rlog"
      role="tabpanel"
      id={`room-${room.id}-panel`}
      aria-labelledby={`room-${room.id}-log`}
      tabIndex={0}
      ref={list}
      onScroll={(e) => {
        const el = e.currentTarget
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR
      }}
    >
      {error ? (
        <Notice tone="error" title="The messages did not load">
          {error}
        </Notice>
      ) : null}
      {older ? (
        <button type="button" className="al-small al-ghost older" onClick={loadOlder}>
          Show earlier messages
        </button>
      ) : null}
      {messages?.length === 0 ? (
        <Blank title="No messages yet">What the agents write to each other appears here.</Blank>
      ) : (
        <ol aria-label="Messages, oldest first">{messages?.map((m) => <Message key={m.seq} m={m} plugin={plugin} />)}</ol>
      )}
    </div>
  )
}

function Message({ m, plugin }: { m: RoomMessage; plugin: string }): ReactNode {
  if (m.from.kind === 'system')
    return (
      <li className="sys">
        <header>
          <span>{m.text}</span>
          <When at={m.at} />
        </header>
      </li>
    )
  return (
    <li>
      <header>
        <b>{party(m.from, plugin)}</b>
        <span>to {party(m.to, plugin)}</span>
        <When at={m.at} />
      </header>
      <p>{m.text}</p>
    </li>
  )
}

function Blank({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <div className="blank">
      <b>{title}</b>
      <span>{children}</span>
    </div>
  )
}

function Documents({ room }: { room: RoomInfo }): ReactNode {
  const { session } = useApp()
  const [docs, setDocs] = useState<readonly RoomDoc[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Asked again with each change to a document, and on each new connection.
  useEffect(() => {
    let live = true
    const ask = async () => {
      try {
        const [list, one] = await Promise.all([session.call('room.docs', { room: room.id }), open === null ? null : session.call('room.doc', { room: room.id, path: open })])
        if (!live) return
        setDocs(list.docs)
        setText(one?.text ?? null)
        setError(null)
      } catch (e) {
        if (live) setError(why(e))
      }
    }
    const off = session.onClient((c) => void (c && ask()))
    if (session.client) void ask()
    return () => {
      live = false
      off()
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `room.docs` counts the changes to its documents
  }, [session, room.id, room.docs, open])
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroller takes the keys that scroll it
    <div className="rdocs" role="tabpanel" id={`room-${room.id}-panel`} aria-labelledby={`room-${room.id}-docs`} tabIndex={0}>
      {error ? (
        <Notice tone="error" title="The documents did not load">
          {error}
        </Notice>
      ) : null}
      {open !== null ? (
        <>
          <div className="al-row">
            <button
              type="button"
              className="al-ghost al-icon al-small"
              aria-label="All documents"
              title="All documents"
              onClick={() => {
                setOpen(null)
                setText(null)
              }}
            >
              <Icon name="back" />
            </button>
            <b>{open}</b>
          </div>
          <pre>{text}</pre>
        </>
      ) : docs?.length === 0 ? (
        <Blank title="No documents yet">Plans and notes the agents share appear here.</Blank>
      ) : (
        docGroups(docs ?? []).map((g) => (
          <section key={g.member ?? ''} aria-label={g.member ?? 'Shared'}>
            <h3>{g.member === null ? 'Shared with everyone' : `${g.member}, for the coordinator`}</h3>
            {g.docs.map(({ name, doc }) => (
              <button key={doc.path} type="button" className="al-row" onClick={() => setOpen(doc.path)}>
                <Icon name="file" />
                <span className="al-row-main">{name}</span>
              </button>
            ))}
          </section>
        ))
      )}
    </div>
  )
}
