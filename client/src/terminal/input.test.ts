import { ProtocolError } from '@agentloft/sdk/client.ts'
import { describe, expect, it } from 'vitest'
import { byMouse, createInput, INPUT_MAX, KeyOwner, PATIENCE_MS } from './input.ts'

/** A daemon that answers each `terminal.input` as the test says, and a clock the test moves. */
function rig(answer: (terminal: number, data: string) => Promise<unknown>) {
  const calls: { terminal: number; data: string }[] = []
  let now = 0
  let timers: { at: number; fn: () => void }[] = []
  const input = createInput({
    call: (terminal, data) => {
      calls.push({ terminal, data })
      return answer(terminal, data)
    },
    later: (fn, ms) => void timers.push({ at: now + ms, fn }),
    now: () => now,
  })
  const cuts: { terminal: number; text: string }[] = []
  input.onCut((terminal, text) => cuts.push({ terminal, text }))
  /** Moves the clock, running what falls due, and lets the answers settle; at most 1000 timers. */
  const advance = async (ms: number) => {
    const end = now + ms
    for (let i = 0; i < 1000; i++) {
      await new Promise((r) => setTimeout(r, 0))
      const due = timers.filter((t) => t.at <= end).toSorted((a, b) => a.at - b.at)[0]
      if (!due) break
      timers = timers.filter((t) => t !== due)
      now = due.at
      due.fn()
    }
    now = end
    await new Promise((r) => setTimeout(r, 0))
  }
  const to = (terminal: number) => calls.filter((c) => c.terminal === terminal).map((c) => c.data)
  return { input, calls, cuts, advance, to }
}

const full = () => Promise.reject(new ProtocolError('inputFull', 'whatever the words'))

describe('input', () => {
  it('a stalled paste holds its own terminal only', async () => {
    // Terminal 1's program stopped reading; terminal 2's reads.
    const r = rig((terminal) => (terminal === 1 ? full() : Promise.resolve({})))
    const paste = 'p'.repeat(3 * INPUT_MAX)
    r.input.send(1, paste)
    r.input.send(2, 'l')
    r.input.send(2, 's')
    await r.advance(0)
    // Terminal 2's keys went while terminal 1's first piece waits to be taken.
    expect(r.to(2).join('')).toBe('ls')
    await r.advance(PATIENCE_MS / 2)
    r.input.send(2, '\r')
    await r.advance(0)
    expect(r.to(2).join('')).toBe('ls\r')
    // Terminal 1 was tried again and again with its first piece only, never a later one.
    expect(new Set(r.to(1))).toEqual(new Set(['p'.repeat(INPUT_MAX)]))
    expect(r.to(1).length).toBeGreaterThan(1)
    // Its patience runs out: the rest is dropped, with a word told by the code, not the message.
    await r.advance(PATIENCE_MS)
    expect(r.cuts).toEqual([{ terminal: 1, text: 'Paste cut short: whatever the words' }])
    const tries = r.to(1).length
    await r.advance(PATIENCE_MS)
    expect(r.to(1).length).toBe(tries)
    r.input.send(2, 'x')
    await r.advance(0)
    expect(r.to(2).at(-1)).toBe('x')
  })

  it('a key never lands in another terminal', async () => {
    const r = rig(() => Promise.resolve({}))
    const keys = new KeyOwner()
    const t1 = { terminal: 1, run: 1 }
    const t2 = { terminal: 2, run: 1 }
    const t1again = { terminal: 1, run: 2 }
    /** One key: keydown with the keys at `focused` and the pane on `atDown`, its data arrives with the pane on `atData`. */
    const press = (focused: number | null, atDown: typeof t1 | null, atData: typeof t1 | null, data: string) => {
      keys.down(focused, atDown)
      const to = keys.route(atData)
      if (to) r.input.send(to.terminal, data)
      keys.up()
    }
    press(1, t1, t1, 'a')
    // The pane was remounted with another terminal between keydown and the key's data: dropped.
    press(1, t1, t2, 'b')
    // The same terminal's new run is another program: dropped.
    press(1, t1, t1again, 'c')
    // The keys belong to another terminal (or none) while this pane has the browser's focus: dropped.
    press(2, t1, t1, 'd')
    press(null, t1, t1, 'e')
    press(1, null, null, 'f')
    // Input with no key (a paste from the menu) goes to what the pane shows.
    const pasted = keys.route(t2)
    if (pasted) r.input.send(pasted.terminal, 'g')
    await r.advance(0)
    expect(r.calls).toEqual([
      { terminal: 1, data: 'a' },
      { terminal: 2, data: 'g' },
    ])
  })

  it("a key down just after the keys moved to another terminal is that terminal's, never this pane's", () => {
    const keys = new KeyOwner()
    const t1 = { terminal: 1, run: 1 }
    // The keys moved to terminal 2 (a panel's program picked by its key) while this pane still shows 1 and has the focus.
    keys.down(2, t1)
    expect([keys.route(t1), keys.elsewhere(t1)]).toEqual([null, 2])
    // Shown here by then (the pane moved on to 2): the key's data is this pane's to take as typed before.
    expect(keys.elsewhere({ terminal: 2, run: 1 })).toBeNull()
    // The keys on this pane's terminal, or on none: nothing is anyone else's.
    keys.down(1, t1)
    expect(keys.elsewhere(t1)).toBeNull()
    keys.down(null, t1)
    expect(keys.elsewhere(t1)).toBeNull()
    // Another run of the shown terminal is not another terminal: dropped, as before.
    keys.down(1, { terminal: 1, run: 2 })
    expect([keys.route(t1), keys.elsewhere(t1)]).toEqual([null, null])
  })

  it('a refusal that is not a full queue stops that terminal at once, without a word', async () => {
    const r = rig((terminal) => (terminal === 1 ? Promise.reject(new ProtocolError('failed', 'the program has exited')) : Promise.resolve({})))
    r.input.send(1, 'x'.repeat(2 * INPUT_MAX))
    await r.advance(0)
    expect(r.to(1)).toHaveLength(1)
    expect(r.cuts).toEqual([])
  })

  it('a reset drops what waits, and an old answer does not touch the new queue', async () => {
    let release!: () => void
    const r = rig((terminal) => (terminal === 1 ? new Promise<void>((res) => (release = res)) : Promise.resolve({})))
    r.input.send(1, 'a')
    r.input.send(1, 'b')
    r.input.reset()
    r.input.send(1, 'c')
    release()
    await r.advance(0)
    expect(r.to(1)).toEqual(['a', 'c'])
  })
})

describe('byMouse', () => {
  it('knows a mouse report, and the arrows of a wheel, from what is typed', () => {
    for (const report of ['\x1b[<35;1;10M', '\x1b[<0;5;5M\x1b[<0;5;5m', '\x1b[M#!!']) expect(byMouse(report, false)).toBe(true)
    expect([byMouse('\x1b[A\x1b[A', true), byMouse('\x1bOB', true), byMouse('\x1b[A', false)]).toEqual([true, true, false])
    for (const typed of ['a', '35;1;10M', '\r', '\x1b[200~hi\x1b[201~', '']) expect(byMouse(typed, true)).toBe(false)
  })
})
