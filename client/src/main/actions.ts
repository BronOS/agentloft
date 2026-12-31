// Every call to the daemon the main window makes, and what the person is told about it: a refusal becomes a sentence
// here ("A group holds 16 tabs at most."), so no part of the window words one itself.

import { appWindow, type AppWindow } from '@agentloft/sdk/bridge.ts'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import type {
  EntryId,
  FileAt,
  FileOpener,
  FilePlace,
  FilesOpened,
  Item,
  Launch,
  Layout,
  LayoutItem,
  LayoutRefusal,
  Methods,
  MoveTo,
  NodeId,
  PagePlace,
  ProjectId,
  ProjectInfo,
  Top,
  Zone,
} from '@agentloft/sdk/protocol.gen.ts'
import { panes, topOfFile } from '@agentloft/sdk/layout.ts'
import { why, type Ask } from '../context.ts'
import { held } from '../files/held.ts'
import { parts } from '../files/names.ts'
import { openInSystem } from '../files/system.ts'
import { routePath } from '../session/routes.ts'
import type { Model } from '../session/model.ts'
import type { Status } from '../session/session.ts'
import { roomName } from '../rooms/names.ts'
import { focus, wentOn } from '../terminal/focus.ts'
import { openedHere, viewportHint } from '../terminal/TerminalView.tsx'
import type { PanelStore } from './panelStore.ts'
import { itemOfKey, leafOfKey, sideOf } from './shown.ts'
import { askValue, mayRunUnseen, asksBeforeClose, isLone, ownersAlone } from './tabs.ts'

export interface Actions {
  /** Opens a terminal in this window's project; its id, or null when it did not open (the person is told why). */
  open(launch: Launch, o?: { title?: string; place?: MoveTo }): Promise<number | null>
  /** Starts a New tab menu entry. */
  openEntry(entry: EntryId): Promise<number | null>
  /** Moves a tab, pane, split or group; the revision that holds the move, or null when it was refused. */
  move(item: LayoutItem, to: MoveTo): Promise<number | null>
  rename(item: LayoutItem, name: string): Promise<void>
  /** Turns a split's panes, or a group's members, into tabs. */
  dissolve(node: NodeId): Promise<void>
  /**
   * Closes terminals; asks first as the project or the setting says (one tab), and for more than one (a group or split)
   * unless that says never.
   * `asked`: the person already said yes.
   */
  close(terminals: number[], o?: { asked?: boolean }): void
  /**
   * Closes a plugin view, whatever "Ask before closing a tab" says: nothing runs in it that closing would stop. One its
   * page marked not saved asks first (the daemon asks the page).
   */
  closeView(placement: number): void
  /** Opens an empty page of the Browser (or its home page), where the settings say, or in the panel named. */
  openPage(side?: Zone): Promise<void>
  /** Opens a web address in the Browser; `beside`: at the right of that open file, where a split can be, else in a tab. */
  openAddress(address: string, beside?: number): Promise<void>
  placePage(page: number, place: PagePlace): Promise<void>
  closePage(page: number): void
  /** Moves an open file to a tab of its own or an overlay; it is kept then. */
  placeFile(file: number, place: FilePlace): Promise<void>
  /** Shows what became of a file that this window had opened. `keys`: with the keys. */
  showOpened(it: FilesOpened, project: string, keys?: boolean): Promise<void>
  /** Opens a file of a project with what the person chose for it. `by`: a plugin whose page the person clicked in, which
   * gains nothing by it. */
  openFile(at: Methods['files.open']['params']): Promise<void>
  /** Opens a file the person clicked in a terminal, over it when the terminal is an overlay itself. It stays open. */
  openPath(project: string, path: string, line?: number, over?: boolean): void
  /** Opens a file, a pane's or by its path, with another opener: its pane is kept then, and a command's terminal takes
   * the pane's place. Whoever asked says why it could not. */
  openFileWith(at: FileAt, how: { opener: FileOpener; place: FilePlace; always: boolean }): Promise<void>
  /** Keeps the preview: the next file looked at does not take its place. */
  keepFile(file: number): void
  /** Closes a file's pane; the file itself stays. */
  closeFile(file: number): void
  /** Shows a room where it is, or puts it there: the right panel when it is nowhere. */
  showRoom(room: number, place?: PagePlace): Promise<void>
  /** Hides a room's pane; the room goes on, and a notice says where to find it. */
  hideRoom(room: number): void
  /** A room's ✕: asks whether to end the room or hide it; an ended one is only put away. */
  closeRoom(room: number): void
  /** Ends a room, then closes these of its members' tabs; `hide` puts its pane away too. The caller has asked. */
  endRoom(room: number, o: { hide: boolean; close: number[] }): void
  /** A press of a button an opener put in a terminal's frame. */
  press(terminal: number, button: string): void
  /** Puts a panel of this window in sight, or away. The bottom one, empty, starts a shell there. */
  panel(which: Zone): void
  /** Opens a terminal in a panel and shows it, with the keys. */
  openIn(side: Zone, launch: Launch, title?: string): Promise<void>
  /** Shows a thing of a panel, by its key (shown.ts): now, or once the layout puts it in one. */
  showDocked(key: string): void
  /** Moves a thing to a panel: in front of `before`, else last. One from outside the panels is shown there, one of a
   * panel only when it was on show. */
  dock(key: string, to: Zone, before?: string | null): Promise<void>
  openProject(id: ProjectId, newWindow?: boolean): void
  /** Shows a terminal this window's person had opened in another way than `open` (an installer's), as `open` shows its own. */
  opened(terminal: number): void
  /** Shows a tab of any project: here when it is this window's project (or in a browser), else in its own window. */
  showTab(project: ProjectId, terminal: number): void
}

/** The session's `call`, or a fake with its signature. */
export type Call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) => Promise<Methods[M]['result']>

export interface ActionDeps {
  call: Call
  /** Read at each call: the window's project and the model as they are then. */
  project(): ProjectInfo | null
  model(): Model
  /** The terminal on screen. */
  shown(): number | null
  notice(text: string, opts?: { error?: boolean }): void
  ask(d: Ask): void
  /** This window's panels in its project; null for a guest, or with no project. */
  panels(): PanelStore | null
  /** A terminal this window opened (the person's act): the window may switch to it. */
  opened(terminal: number): void
  /** The terminal of the person's command for a file, new or there already: shown where it is, with the keys. */
  openedCommand(terminal: number): void
  /** A page opened or moved here: shown where it is, with the keys. */
  openedPage(page: number): void
  /** A room shown or moved here: shown where it is, with the keys. */
  openedRoom(room: number): void
  /** The same for a file. */
  openedFile(file: number, keys?: boolean): void
  /** A close from here went through; `next`: the tab after it (else before it) in its project, as it was; `wentOn`: the
   * person has gone on to another control since they asked. */
  closed(terminal: number, next: number | null, wentOn: boolean): void
  /** Shows a project: in the desktop app in its own window, in a browser here; `newWindow`: one more window onto it. */
  openProject(id: ProjectId, newWindow: boolean): void
  showTab(project: ProjectId, terminal: number): void
}

const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }

/** The terminals a layout item holds: a pane's own, or every pane of a split or group. */
function terminalsOf(l: Layout, item: LayoutItem): number[] {
  if (item.kind === 'terminal') return [item.terminal]
  // A plugin view, a page, a room or a file holds no terminal.
  if (item.kind !== 'node') return []
  const find = (t: Top | Item): number[] | null => {
    if (isLone(t)) return null
    if (t.id === item.node) return panes(t)
    for (const c of t.kind === 'group' ? t.members : t.children) {
      const hit = find(c)
      if (hit) return hit
    }
    return null
  }
  for (const t of l.main) {
    const hit = find(t)
    if (hit) return hit
  }
  return []
}

/**
 * Who no longer sees terminals moved out of the tab row: a guest sees the tab row only, and there no file opened in a
 * terminal program, no installer and no sign-in. The online guests of the project whose scope covers any of them; null when nobody is watching.
 */
export function lostSight(m: Model, project: ProjectId, terminals: readonly number[]): string | null {
  const own = new Set((m.tabs[project] ?? []).filter(ownersAlone).map((t) => t.terminal))
  const seen = terminals.filter((t) => !own.has(t))
  if (seen.length === 0) return null
  const names = (m.access?.guests ?? [])
    .filter((g) => g.online && g.project === project && (g.scope === 'all' || g.tabs.some((t) => seen.includes(t))))
    .map((g) => g.name)
  if (names.length === 0) return null
  if (names.length === 1) return `${names[0]} no longer sees it.`
  if (names.length === 2) return `${names[0]} and ${names[1]} no longer see it.`
  return `${names.length} guests no longer see it.`
}

/** A cap a layout change would pass, in words: the caps the daemon keeps (16 tabs a group, 8 panes a split, 4 deep). */
function capWords(cap: number): string {
  switch (cap) {
    case 16:
      return 'A group holds 16 tabs at most.'
    case 8:
      return 'A split holds 8 panes at most.'
    case 4:
      return 'Splits go 4 deep at most.'
    case 2:
      return 'An agent keeps 2 overlays open at most.'
    default:
      return `That would pass the limit of ${cap}.`
  }
}

function layoutWords(r: LayoutRefusal): string {
  switch (r.kind) {
    case 'gone':
      return 'It is gone: another window or its program closed it.'
    case 'full':
      return capWords(r.cap)
    case 'nested':
      return 'A group cannot go inside a split or another group.'
    case 'noHost':
      return 'Nothing can show it there yet.'
  }
}

/** The daemon's own words as a sentence: a capital first, a full stop last. */
function sentence(text: string): string {
  const t = text.trim().replace(/[.:;,]*$/, '')
  if (!t) return 'Something went wrong.'
  return `${t[0]!.toUpperCase()}${t.slice(1)}.`
}

/** A failed call, as a sentence for the person. */
/** Why an agent did not open, by the daemon's reason, and what the person can do about it. */
const AGENT_REFUSALS: Record<string, string> = {
  agentNotInstalled: 'The agent is not installed on this computer. Install it from the + menu or in Settings › Agents.',
  agentNotApproved: 'Its plugin is not approved yet: choose the agent in the + menu to review it.',
  agentOff: 'Its plugin is off in this project. Turn it on in Settings › Agents.',
  adapterFailed: 'Its plugin stopped working. Its page in Settings › Plugins has the log and Restart.',
  modelNotListed: 'That model is no longer offered. Pick another in the entry’s dialog in Settings › New tab menu.',
  noIsolatedMode: 'This agent has no isolated mode.',
  untrustedFolder: 'The agent does not trust this project’s folder yet. Start it once in a terminal here and accept the folder.',
  homeSourceBroken: 'The agent’s own settings could not be read. Its plugin’s log in Settings › Plugins says why.',
}

export function refusalWords(e: unknown): string {
  if (!(e instanceof ProtocolError)) return sentence(why(e))
  const agent = e.reason ? AGENT_REFUSALS[e.reason] : undefined
  if (agent) return agent
  switch (e.code) {
    case 'refused':
      return 'This window may not do that, or what it names is gone.'
    case 'limited':
      return `Too much at once: try again in ${Math.max(1, Math.ceil((e.retryMs ?? 1000) / 1000))} s.`
    case 'badParams':
    case 'badMessage':
      return 'agentloft could not read the request: this page may be older than agentloft. Reload it.'
    case 'unknownMethod':
      return 'This agentloft cannot do that yet.'
    case 'inputFull':
      return 'The program is not reading what is typed.'
    case 'notHello':
    case 'unauthenticated':
      return 'This window is not signed in to agentloft.'
    case 'protocolMismatch':
      return 'agentloft was updated: reload the page.'
    case 'failed':
      return e.refusal ? layoutWords(e.refusal) : sentence(why(e))
    case 'timeout':
      return 'No answer in time: try again.'
    case 'cancelled':
      return 'It was stopped before it finished.'
    case 'unavailable':
      return 'That is not available right now.'
  }
}

/** What the window says while the daemon is away, or null while it is there. */
export function downNotice(status: Status, guest: boolean): { title: string; text: string; countdown: boolean } | null {
  switch (status.kind) {
    case 'stopped':
      // Stopped on purpose: no countdown, nothing to retry by hand. The page comes back by itself once it runs again.
      return {
        title: 'agentloft is stopped',
        text: guest
          ? 'The host stopped it. This page comes back by itself when the host starts it again.'
          : 'It was stopped on purpose. Start it again from the agentloft app, or with agentloft-daemon in a terminal; this page comes back by itself.',
        countdown: false,
      }
    case 'reconnecting':
      return { title: 'agentloft is not answering', text: 'Check that it is running on this computer.', countdown: true }
    default:
      return null
  }
}

/** Terminals this page sent a close for (after any question was answered yes), until their end is read: an overlay's
 * end then reads as closed here. A close that asks and is cancelled never gets here. */
export const closesSent = new Set<number>()

/** Open files this page sent a close for: the tab that takes the place of one gets the keys. */
export const filesClosing = new Set<number>()

/** A file asked for again within this many ms has already gone to the system's app. */
const TWICE = 1000

export function createActions(d: ActionDeps): Actions {
  /** What went to the system's app last. */
  let handed = { what: '', at: -Infinity }
  const fail = (what: string) => (e: unknown) => d.notice(`${what} ${refusalWords(e)}`, { error: true })
  const layout = () => {
    const p = d.project()
    return p ? (d.model().layouts[p.id]?.layout ?? EMPTY) : EMPTY
  }
  /** Closing this one tab asks first, as its project or the setting says. */
  const asks = (terminal: number) => {
    const p = d.project()
    const t = p ? d.model().tabs[p.id]?.find((x) => x.terminal === terminal) : undefined
    return t !== undefined && asksBeforeClose(t, p, d.model().settings)
  }

  /** Whether a shell's close waits for the daemon to say if something runs in it. */
  const shellAsks = (terminal: number) => {
    const p = d.project()
    const t = p ? d.model().tabs[p.id]?.find((x) => x.terminal === terminal) : undefined
    return t !== undefined && mayRunUnseen(t) && askValue(p, d.model().settings) === 'whenRunning'
  }
  const looking = new Set<number>()

  /** An open file as this window draws it now: what is meant for it is refused once its pane shows another. */
  const pane = (file: number) => {
    const f = d.model().files[file]
    return f ? { file, generation: f.generation } : null
  }

  /** A shell for the empty bottom panel is on its way. */
  let starting = false

  const opened = (terminal: number) => {
    openedHere.add(terminal)
    d.opened(terminal)
    return terminal
  }

  const closeOne = (terminal: number) => {
    const m = d.model()
    const tab = m.projects.flatMap((p) => m.tabs[p.id] ?? []).find((t) => t.terminal === terminal)
    const list = tab ? (m.tabs[tab.project] ?? []) : []
    const at = list.findIndex((t) => t.terminal === terminal)
    const next = list[at + 1] ?? list[at - 1] ?? null
    const undo = focus.closing(terminal)
    const moved = wentOn()
    closesSent.add(terminal)
    d.call('terminal.close', { terminal })
      .then(() => d.closed(terminal, next?.terminal ?? null, moved()))
      .catch((e: unknown) => {
        undo()
        closesSent.delete(terminal)
        fail('The tab did not close.')(e)
      })
  }

  return {
    async open(launch, o = {}) {
      const p = d.project()
      if (!p) return null
      try {
        const { terminal } = await d.call('terminal.open', {
          project: p.id,
          launch,
          ...(o.title ? { title: o.title } : {}),
          ...(o.place ? { place: o.place } : {}),
          cols: viewportHint.cols,
          rows: viewportHint.rows,
        })
        return opened(terminal)
      } catch (e) {
        fail('The tab did not open.')(e)
        return null
      }
    },
    async openEntry(entry) {
      const p = d.project()
      if (!p) return null
      try {
        const { terminal } = await d.call('terminal.openEntry', { project: p.id, entry, cols: viewportHint.cols, rows: viewportHint.rows })
        return opened(terminal)
      } catch (e) {
        fail('It did not open.')(e)
        return null
      }
    },
    async move(item, to) {
      const p = d.project()
      if (!p) return null
      // Read before the move: a docked terminal leaves the tab row, and with it every guest's sight.
      const moving = terminalsOf(layout(), item)
      try {
        const { rev } = await d.call('layout.move', { project: p.id, item, to })
        const lost = to.kind === 'dock' ? lostSight(d.model(), p.id, moving) : null
        if (lost) d.notice(lost)
        return rev
      } catch (e) {
        fail('It did not move.')(e)
        return null
      }
    },
    async rename(item, name) {
      const p = d.project()
      if (!p || (item.kind !== 'terminal' && item.kind !== 'node')) return
      const call =
        item.kind === 'terminal'
          ? d.call('terminal.rename', { terminal: item.terminal, title: name })
          : d.call('layout.rename', { project: p.id, node: item.node, name })
      await call.then(() => {}, fail('It was not renamed.'))
    },
    async dissolve(node) {
      const p = d.project()
      if (!p) return
      await d.call('layout.dissolve', { project: p.id, node }).then(() => {}, fail('It was not ungrouped.'))
    },
    close(terminals, o = {}) {
      if (terminals.length === 0) return
      if (!o.asked && (terminals.length > 1 ? askValue(d.project(), d.model().settings) !== 'never' : asks(terminals[0]!))) {
        return d.ask({ kind: 'close', terminals })
      }
      const one = terminals[0]!
      if (!o.asked && terminals.length === 1 && shellAsks(one)) {
        // One answer at a time: a second click while it is on its way changes nothing.
        if (looking.has(one)) return
        looking.add(one)
        void d
          .call('terminal.foreground', { terminal: one })
          // No answer: better one question too many than a job lost.
          .then((f) => f.running, () => true)
          .then((running) => {
            looking.delete(one)
            if (running) d.ask({ kind: 'close', terminals })
            else closeOne(one)
          })
        return
      }
      for (const t of terminals) closeOne(t)
    },
    closeView(placement) {
      const p = d.project()
      if (p) d.call('view.close', { project: p.id, placement }).catch(fail('The view was not closed.'))
    },
    async openPage(side) {
      const p = d.project()
      if (!p) return
      if (side) {
        // A tab on its way there: the daemon opens a page in the right panel or as a tab, and the right panel would show it.
        const at = await d.call('browser.open', { project: p.id, address: '', new: true, place: 'tab' }).then((r) => r.page.id, fail('The Browser did not open.'))
        if (typeof at !== 'number') return
        await this.dock(`w${at}`, side)
        return d.openedPage(at)
      }
      await d.call('browser.open', { project: p.id, address: '', new: true }).then((r) => d.openedPage(r.page.id), fail('The Browser did not open.'))
    },
    async openAddress(address, beside) {
      const p = d.project()
      if (!p) return
      const { page } = await d.call('browser.open', { project: p.id, address, new: true, ...(beside === undefined ? {} : { place: 'tab' as const }) })
      // The file may be in an overlay or a panel, or its split full: the page stays a tab then, as a file does.
      if (beside !== undefined) await d.call('layout.move', { project: p.id, item: { kind: 'page', page: page.id }, to: { kind: 'beside', pane: { file: beside }, side: 'right' } }).catch(() => {})
      d.openedPage(page.id)
    },
    async placePage(page, place) {
      await d.call('browser.place', { page, place }).then(() => d.openedPage(page), fail('It did not move.'))
    },
    closePage(page) {
      d.call('browser.close', { page }).catch(fail('The page was not closed.'))
    },
    async placeFile(file, place) {
      const at = pane(file)
      if (at) await d.call('files.place', { ...at, place }).then(() => d.openedFile(file), fail('It did not move.'))
    },
    async openFile(at) {
      // A plugin's page that only previews keeps the keys: the person goes on from file to file there.
      await this.showOpened(await d.call('files.open', at), at.project, at.by === undefined || at.keep !== false)
    },
    async showOpened(it, project, keys = true) {
      if (it.kind === 'terminal') return d.openedCommand(it.terminal)
      // The daemon answers it only to the app's own window here.
      if (it.kind === 'system') {
        // A double click asks twice, and an app started twice may be two windows.
        const what = `${project}\n${it.path}`
        const now = performance.now()
        const twice = handed.what === what && now - handed.at < TWICE
        handed = { what, at: now }
        return twice ? undefined : openInSystem?.(project, it.path)
      }
      if (d.project()?.id === project) return d.openedFile(it.file.id, keys)
      const { name } = parts(it.file.path)
      d.notice(`${name} is open in ${d.model().projects.find((p) => p.id === project)?.name ?? 'its project'}`)
    },
    openPath(project, path, line, over = false) {
      this.openFile({ project, path, keep: true, ...(line ? { line } : {}), ...(over ? { place: 'overlay' as const } : {}) }).catch(fail('The file did not open.'))
    },
    async openFileWith(at, how) {
      const it = await d.call('files.openWith', { ...at, ...how })
      if (it.kind === 'file') d.openedFile(it.file.id)
      else if (it.kind === 'terminal') d.openedCommand(it.terminal)
    },
    keepFile(file) {
      const at = pane(file)
      if (at) d.call('files.keep', at).catch(fail('The tab was not kept.'))
    },
    closeFile(file) {
      const at = pane(file)
      if (!at) return
      // What the person closes is the file as it was opened by now: opened again before the daemon hears of it, by them or by an
      // agent, it stays.
      const opens = d.model().files[file]?.opens ?? 0
      const close = () => {
        filesClosing.add(file)
        // One pane of a split with the keys in it: once it is gone they are the shown terminal's. A file that is the tab
        // on show has its successor instead (Main.tsx), and an overlay's keys are the stack's.
        const shown = topOfFile(layout(), file) ? d.shown() : null
        d.call('files.close', { ...at, opens }).then(
          () => {
            if (shown !== null && focus.terminal === null) focus.take(shown)
          },
          (e: unknown) => {
            filesClosing.delete(file)
            held.stays?.(file)
            if (!(e instanceof ProtocolError && e.reason === 'changed')) fail('The file was not closed.')(e)
          },
        )
      }
      // What is typed in it is saved first. When it cannot be, the pane comes in sight and asks.
      const saved = held.closing?.(at)
      if (saved) void saved.then((may) => (may === true ? close() : may === false && d.openedFile(file)))
      else close()
    },
    async showRoom(room, place) {
      await d.call('room.show', { room, ...(place ? { place } : {}) }).then(() => d.openedRoom(room), fail('The room did not open.'))
    },
    hideRoom(room) {
      const info = d.model().rooms[room]
      const said = `“${roomName(info)}” is hidden${info?.ended ? '' : ', its agents go on'}. To see it again: the project menu › Rooms.`
      d.call('room.hide', { room }).then(() => d.notice(said), fail('The room was not hidden.'))
    },
    closeRoom(room) {
      const info = d.model().rooms[room]
      if (info && !info.ended) d.ask({ kind: 'closeRoom', room })
      else this.hideRoom(room)
    },
    endRoom(room, o) {
      const name = roomName(d.model().rooms[room])
      d.call('room.end', { room, closing: o.close })
        .then(async () => {
          for (const t of o.close) closeOne(t)
          if (!o.hide) return
          await d.call('room.hide', { room })
          d.notice(`“${name}” ended. You can still read it: the project menu › Rooms.`)
        })
        .catch(fail('The room was not closed.'))
    },
    press(terminal, button) {
      d.call('frame.press', { terminal, button }).catch(fail('The button did nothing.'))
    },
    panel(which) {
      const panels = d.panels()
      if (!panels) return
      const p = panels.state.sides[which]
      if (which !== 'bottom' || p.open || p.keys.length) return panels.panel(which)
      // Nothing at the bottom to show: a shell, one however often it is pressed until it is there.
      if (starting) return
      starting = true
      void this.openIn('bottom', { kind: 'shell' }).finally(() => (starting = false))
    },
    async openIn(side, launch, title) {
      const t = await this.open(launch, { ...(title === undefined ? {} : { title }), place: { kind: 'dock', where: side } })
      if (t !== null) this.showDocked(`t${t}`)
    },
    showDocked(key) {
      d.panels()?.show(key)
      const leaf = leafOfKey(key)
      if (typeof leaf === 'number') focus.take(leaf)
    },
    async dock(key, to, before = null) {
      const panels = d.panels()
      const inPanel = panels !== null && sideOf(panels.state.sides, key) !== null
      const settle = panels?.move(key, to, before)
      const rev = await this.move(itemOfKey(key), { kind: 'dock', where: to, ...(before === null ? {} : { before: leafOfKey(before) }) })
      settle?.(rev)
      if (rev !== null && !inPanel) d.panels()?.show(key)
    },
    opened: (terminal) => void opened(terminal),
    openProject: (id, newWindow = false) => d.openProject(id, newWindow),
    showTab: (project, terminal) => d.showTab(project, terminal),
  }
}

/** Opening a project, or one of its tabs. In the desktop app it opens in its own window, or brings that window forward
 * if one is open (showing the tab there), and this window keeps its project; a window with no project yet shows it here,
 * unless another window does. In a browser there are no windows to open: `show` shows it here. */
export async function openOwn(
  to: { project: ProjectId; terminal?: number },
  here: ProjectId | null,
  show: () => void,
  b: AppWindow | null = appWindow,
): Promise<void> {
  if (!b || to.project === here) return show()
  if (here === null && !(await b.windows()).some((w) => !w.here && w.project === to.project)) return show()
  await b.openProject(to.project, to.terminal)
}

/** "Open in a new window": one more window onto the project, beside this one; in a browser, a new tab at its address. */
export function projectWindow(id: ProjectId): void {
  if (appWindow) void appWindow.openWindow(id)
  else open(routePath({ page: 'main', project: id }), '_blank', 'noopener')
}
