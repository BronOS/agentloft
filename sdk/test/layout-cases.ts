// One or more cases for every layout intent and every place a terminal can be moved to, written against the sdk's
// public modules only (anything a plugin could import). The two `Record`s are built from the generated method map and
// the `MoveTo` union: a new layout method or a new `to` kind without a case here does not compile.
//
// A case's `run` changes the layout of its own project (`w.project`) through client A. Its `refused.run`, when there is
// one, then tries one thing the daemon must refuse, on the state `run` left, and names the answer it expects.

import type { Client } from '@agentloft/sdk/client.ts'
import type {
  Button,
  ErrorCode,
  LayoutRefusal,
  Methods,
  MoveTo,
  NodeId,
  ProjectId,
  TerminalId,
} from '@agentloft/sdk/protocol.gen.ts'
import { terminalsOnly, type TerminalLayout as Layout, type TerminalTop as Top } from '@agentloft/sdk/layout.ts'

export type LayoutMethod = Extract<
  keyof Methods,
  `layout.${string}` | `overlay.${string}` | `frame.${string}` | 'terminal.open' | 'terminal.openEntry'
>

/** What a case may use: its own project, and short ways to set it up. */
export interface World {
  readonly project: ProjectId
  /** Opens a shell as a plain last tab and answers its id. */
  open(title?: string): Promise<TerminalId>
  /** The project's layout and `rev`, from a fresh `state.sync` of client A. */
  layout(): Promise<{ rev: number; layout: Layout }>
  /** The id of the split or group in the top row that holds `terminal`. */
  node(terminal: TerminalId): Promise<NodeId>
}

export type Case = {
  name: string
  run(a: Client, w: World): Promise<void>
  refused?: {
    run(a: Client, w: World): Promise<unknown>
    code: ErrorCode
    /** The typed refusal, for a layout refusal only. `gone` is a race between the router and the commit: tested in Rust. */
    why?: Exclude<LayoutRefusal['kind'], 'gone'>
  }
}

/** At least one case each. */
type Cases = [Case, ...Case[]]

// The caps of the layout, as the design states them.
const GROUP_CAP = 16
const SPLIT_CAP = 8
const OVERLAY_CAP = 8

const term = (terminal: TerminalId) => ({ kind: 'terminal' as const, terminal })
const node = (id: NodeId) => ({ kind: 'node' as const, node: id })
const shell = { kind: 'shell' as const }

function move(a: Client, w: World, terminal: TerminalId, to: MoveTo) {
  return a.call('layout.move', { project: w.project, item: term(terminal), to })
}

/** `n` shells, each a plain tab. */
async function tabs(w: World, n: number): Promise<TerminalId[]> {
  const out: TerminalId[] = []
  for (let i = 0; i < n; i++) out.push(await w.open(`t${i + 1}`))
  return out
}

/** Every terminal under a top-row item. */
export function terminalsOf(item: Top): TerminalId[] {
  if (item.kind === 'pane') return [item.terminal]
  if (item.kind === 'split') return item.children.flatMap(terminalsOf)
  return item.members.flatMap(terminalsOf)
}

/** t1 | t2 as a split; answers [t1, t2]. */
async function split(a: Client, w: World): Promise<[TerminalId, TerminalId]> {
  const [t1, t2] = (await tabs(w, 2)) as [TerminalId, TerminalId]
  await move(a, w, t2, { kind: 'beside', pane: t1, side: 'right' })
  return [t1, t2]
}

/** A group of t1 and t2; answers [t1, t2]. */
async function group(a: Client, w: World): Promise<[TerminalId, TerminalId]> {
  const [t1, t2] = (await tabs(w, 2)) as [TerminalId, TerminalId]
  await move(a, w, t2, { kind: 'into', target: term(t1) })
  return [t1, t2]
}

async function overlay(a: Client, w: World, title = 'over'): Promise<TerminalId> {
  return (await a.call('overlay.open', { project: w.project, launch: shell, title, cols: 80, rows: 24 })).terminal
}

/** Resolves once `terminal` is nowhere in the project's layout, from A's own events. */
async function leaves(a: Client, w: World, terminal: TerminalId): Promise<void> {
  const placed = (l: Layout) =>
    [
      ...l.main.flatMap(terminalsOf),
      ...[...l.left, ...l.right, ...l.bottom, ...l.overlays].map((d) => d.terminal),
    ].includes(terminal)
  let stop = () => {}
  const gone = new Promise<void>((resolve) => {
    stop = a.on('layout.changed', (e) => {
      if (e.project === w.project && !placed(terminalsOnly(e.layout))) resolve()
    })
  })
  if (placed((await w.layout()).layout)) await gone
  stop()
}

const buttons = (n: number): Button[] => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, label: `Button ${i}` }))

export const METHODS: Record<LayoutMethod, Cases> = {
  'layout.move': [
    {
      name: 'a tab moves before another',
      async run(a, w) {
        const [t1, , t3] = (await tabs(w, 3)) as [TerminalId, TerminalId, TerminalId]
        await move(a, w, t3, { kind: 'tab', before: term(t1) })
      },
    },
    {
      name: 'a group fills up to its cap, and one more is refused with the cap',
      async run(a, w) {
        const all = await tabs(w, GROUP_CAP + 1)
        await move(a, w, all[1]!, { kind: 'into', target: term(all[0]!) })
        const g = await w.node(all[0]!)
        for (const t of all.slice(2, GROUP_CAP)) await move(a, w, t, { kind: 'into', target: node(g) })
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          const extra = layout.main.find((t) => t.kind === 'pane')!
          const g = layout.main.find((t) => t.kind === 'group')!
          return move(a, w, terminalsOf(extra)[0]!, { kind: 'into', target: node(g.kind === 'group' ? g.id : '') })
        },
        code: 'failed',
        why: 'full',
      },
    },
    {
      name: 'a whole split moves before a tab',
      async run(a, w) {
        const t0 = await w.open('t0')
        const [t1] = await split(a, w)
        await a.call('layout.move', {
          project: w.project,
          item: node(await w.node(t1)),
          to: { kind: 'tab', before: term(t0) },
        })
      },
    },
  ],
  'layout.rename': [
    {
      name: 'a split is named, then the name is cleared',
      async run(a, w) {
        const [t1] = await split(a, w)
        const id = await w.node(t1)
        await a.call('layout.rename', { project: w.project, node: id, name: 'editor + shell' })
        await a.call('layout.rename', { project: w.project, node: id, name: '' })
        await a.call('layout.rename', { project: w.project, node: id, name: 'pair' })
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          const s = layout.main.find((t) => t.kind === 'split')!
          return a.call('layout.rename', {
            project: w.project,
            node: s.kind === 'split' ? s.id : '',
            name: 'x'.repeat(129),
          })
        },
        // A name's 128 characters are one of the layout's caps, so its refusal names the cap.
        code: 'failed',
        why: 'full',
      },
    },
  ],
  'layout.dissolve': [
    {
      name: 'Ungroup all turns a group into tabs',
      async run(a, w) {
        const [t1] = await group(a, w)
        await a.call('layout.dissolve', { project: w.project, node: await w.node(t1) })
      },
      refused: {
        // The node is gone now: an id the router does not know is the unknown-target refusal.
        async run(a, w) {
          return a.call('layout.dissolve', { project: w.project, node: 'no-such-node' })
        },
        code: 'refused',
      },
    },
    {
      name: 'a split turns into tabs',
      async run(a, w) {
        const [t1] = await split(a, w)
        await a.call('layout.dissolve', { project: w.project, node: await w.node(t1) })
      },
    },
  ],
  'terminal.open': [
    {
      name: 'a shell opens beside a pane, below it',
      async run(a, w) {
        const t1 = await w.open('t1')
        await a.call('terminal.open', {
          project: w.project,
          launch: shell,
          title: 'below',
          cols: 80,
          rows: 24,
          place: { kind: 'beside', pane: t1, side: 'down' },
        })
        await move(a, w, await w.open('docked'), { kind: 'dock', where: 'bottom' })
      },
      refused: {
        // A docked pane is not in the top row: nothing opens into it.
        async run(a, w) {
          const { layout } = await w.layout()
          return a.call('terminal.open', {
            project: w.project,
            launch: shell,
            cols: 80,
            rows: 24,
            place: { kind: 'into', target: term(layout.bottom[0]!.terminal) },
          })
        },
        code: 'failed',
        why: 'noHost',
      },
    },
    {
      name: 'a shell opens docked in the right panel',
      async run(a, w) {
        await a.call('terminal.open', {
          project: w.project,
          launch: shell,
          title: 'docked',
          cols: 80,
          rows: 24,
          place: { kind: 'dock', where: 'right' },
        })
      },
    },
  ],
  'terminal.openEntry': [
    {
      name: 'the quick terminal opens once for two presses',
      async run(a, w) {
        const first = await a.call('terminal.openEntry', { project: w.project, entry: 'quick', cols: 80, rows: 24 })
        const again = await a.call('terminal.openEntry', { project: w.project, entry: 'quick', cols: 80, rows: 24 })
        if (first.existing || !again.existing || again.terminal !== first.terminal) {
          throw new Error(`two presses: ${JSON.stringify([first, again])}`)
        }
      },
    },
    {
      name: 'the overlay stack fills up to its cap, and the quick terminal is one too many',
      async run(a, w) {
        for (let i = 0; i < OVERLAY_CAP; i++) await overlay(a, w, `o${i}`)
      },
      refused: {
        async run(a, w) {
          return a.call('terminal.openEntry', { project: w.project, entry: 'quick', cols: 80, rows: 24 })
        },
        code: 'failed',
        why: 'full',
      },
    },
  ],
  'overlay.open': [
    {
      name: 'an overlay opens with a size and a title of its own',
      async run(a, w) {
        await a.call('overlay.open', {
          project: w.project,
          launch: shell,
          title: 'Review',
          size: 80,
          cols: 80,
          rows: 24,
        })
      },
      refused: {
        async run(a, w) {
          return a.call('overlay.open', { project: w.project, launch: shell, size: 30, cols: 80, rows: 24 })
        },
        code: 'badParams',
      },
    },
  ],
  'overlay.close': [
    {
      name: 'the top overlay closes and the one under it is the top',
      async run(a, w) {
        await overlay(a, w, 'under')
        const top = await overlay(a, w, 'top')
        await a.call('overlay.close', { terminal: top })
        // The close is answered once asked; the program then ends and leaves the stack.
        await leaves(a, w, top)
        await w.open('a tab')
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          return a.call('overlay.close', { terminal: terminalsOf(layout.main[0]!)[0]! })
        },
        // Not refused by the router (the tab exists): not possible now.
        code: 'failed',
      },
    },
  ],
  'frame.set': [
    {
      name: 'a frame gets a title and buttons, then the buttons change',
      async run(a, w) {
        const t = await w.open('framed')
        await a.call('frame.set', { terminal: t, title: 'Review', buttons: buttons(2) })
        await a.call('frame.set', { terminal: t, buttons: [{ id: 'done', label: 'Done', icon: 'check' }] })
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          const t = terminalsOf(layout.main[0]!)[0]!
          return a.call('frame.set', { terminal: t, buttons: buttons(5) })
        },
        code: 'badParams',
      },
    },
  ],
  'frame.press': [
    {
      name: 'a press reaches the one who set the button',
      async run(a, w) {
        const t = await w.open('pressed')
        await a.call('frame.set', {
          terminal: t,
          buttons: [
            { id: 'go', label: 'Go' },
            { id: 'off', label: 'Off', disabled: true },
          ],
        })
        const heard = new Promise<void>((resolve) => {
          const stop = a.on('frame.event', (e) => {
            if (e.terminal === t && e.what.kind === 'pressed' && e.what.button === 'go') {
              stop()
              resolve()
            }
          })
        })
        await a.call('frame.press', { terminal: t, button: 'go' })
        await heard
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          return a.call('frame.press', { terminal: terminalsOf(layout.main[0]!)[0]!, button: 'off' })
        },
        code: 'failed',
      },
    },
  ],
}

export const TO: Record<MoveTo['kind'], Cases> = {
  tab: [
    {
      name: 'a pane leaves its split and is a tab again',
      async run(a, w) {
        const [, t2] = await split(a, w)
        await move(a, w, t2, { kind: 'tab' })
      },
    },
    {
      name: 'a member leaves its group',
      async run(a, w) {
        const [, t2] = await group(a, w)
        await move(a, w, t2, { kind: 'tab' })
      },
    },
  ],
  beside: [
    {
      name: 'a split grows to its cap, and one more pane is refused with the cap',
      async run(a, w) {
        const all = await tabs(w, SPLIT_CAP + 1)
        for (const t of all.slice(1, SPLIT_CAP)) await move(a, w, t, { kind: 'beside', pane: all[0]!, side: 'right' })
      },
      refused: {
        async run(a, w) {
          const { layout } = await w.layout()
          const extra = layout.main.find((t) => t.kind === 'pane')!
          const s = layout.main.find((t) => t.kind === 'split')!
          return move(a, w, terminalsOf(extra)[0]!, { kind: 'beside', pane: terminalsOf(s)[0]!, side: 'down' })
        },
        code: 'failed',
        why: 'full',
      },
    },
    {
      name: 'a pane beside a group member makes that member a split, inside the group',
      async run(a, w) {
        const [t1] = await group(a, w)
        const t3 = await w.open('t3')
        await move(a, w, t3, { kind: 'beside', pane: t1, side: 'left' })
        await w.open('alone')
      },
      refused: {
        // A group never sits inside a split: putting one beside a pane is refused as nested.
        async run(a, w) {
          const { layout } = await w.layout()
          const g = layout.main.find((t) => t.kind === 'group')!
          const alone = layout.main.find((t) => t.kind === 'pane')!
          return a.call('layout.move', {
            project: w.project,
            item: node(g.kind === 'group' ? g.id : ''),
            to: { kind: 'beside', pane: terminalsOf(alone)[0]!, side: 'right' },
          })
        },
        code: 'failed',
        why: 'nested',
      },
    },
  ],
  into: [
    {
      name: 'a tab into a tab makes a group, the target first; a group into a group brings its members',
      async run(a, w) {
        const [t1, t2, t3, t4] = (await tabs(w, 4)) as [TerminalId, TerminalId, TerminalId, TerminalId]
        await move(a, w, t2, { kind: 'into', target: term(t1) })
        await move(a, w, t4, { kind: 'into', target: term(t3) })
        await a.call('layout.move', {
          project: w.project,
          item: node(await w.node(t3)),
          to: { kind: 'into', target: node(await w.node(t1)) },
        })
        await move(a, w, await w.open('docked'), { kind: 'dock', where: 'bottom' })
        await w.open('loose')
      },
      refused: {
        // A docked pane is not in the top row: nothing can be grouped with it.
        async run(a, w) {
          const { layout } = await w.layout()
          const loose = layout.main.find((t) => t.kind === 'pane')!
          return move(a, w, terminalsOf(loose)[0]!, { kind: 'into', target: term(layout.bottom[0]!.terminal) })
        },
        code: 'failed',
        why: 'noHost',
      },
    },
  ],
  dock: [
    {
      name: 'a tab moves to the bottom panel, another before it, and one to the right',
      async run(a, w) {
        const [t1, t2, t3] = (await tabs(w, 3)) as [TerminalId, TerminalId, TerminalId]
        await move(a, w, t1, { kind: 'dock', where: 'bottom' })
        await move(a, w, t2, { kind: 'dock', where: 'bottom', before: t1 })
        await move(a, w, t3, { kind: 'dock', where: 'right' })
        await move(a, w, await w.open('t4'), { kind: 'dock', where: 'left' })
        await group(a, w)
      },
      refused: {
        // A panel holds terminals: a whole group does not dock.
        async run(a, w) {
          const { layout } = await w.layout()
          const g = layout.main.find((t) => t.kind === 'group')!
          if (g.kind !== 'group') throw new Error('no group')
          return a.call('layout.move', { project: w.project, item: node(g.id), to: { kind: 'dock', where: 'bottom' } })
        },
        code: 'failed',
        why: 'nested',
      },
    },
  ],
}

/** Intents that change nothing: each answers the current `rev` and sends no event. `setup` may change the layout;
 * `run` is the one intent that must not. */
export const NOOPS: {
  name: string
  setup(a: Client, w: World): Promise<void>
  run(a: Client, w: World): Promise<{ rev: number }>
}[] = [
  {
    name: 'a tab moved to where it is',
    async setup(_a, w) {
      await tabs(w, 2)
    },
    async run(a, w) {
      const { layout } = await w.layout()
      const [t1, t2] = layout.main.flatMap(terminalsOf) as [TerminalId, TerminalId]
      return move(a, w, t1, { kind: 'tab', before: term(t2) })
    },
  },
  {
    name: 'a split renamed to its own name',
    async setup(a, w) {
      const [t1] = await split(a, w)
      await a.call('layout.rename', { project: w.project, node: await w.node(t1), name: 'same' })
    },
    async run(a, w) {
      const { layout } = await w.layout()
      return a.call('layout.rename', {
        project: w.project,
        node: await w.node(terminalsOf(layout.main[0]!)[0]!),
        name: 'same',
      })
    },
  },
]
