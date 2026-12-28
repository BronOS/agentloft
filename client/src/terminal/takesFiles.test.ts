import { afterEach, expect, it } from 'vitest'
import { guardDrops, takesFiles, type Dropped } from './takesFiles.ts'

afterEach(() => document.body.replaceChildren())

/** A drag of files, or of something else, over `at`. */
function drag(type: string, at: Element, kind = 'Files'): DragEvent {
  const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
  const items = [
    { kind: 'file', getAsFile: () => new File([], 'a'), webkitGetAsEntry: () => ({ isDirectory: false }) },
    { kind: 'file', getAsFile: () => new File([], 'docs'), webkitGetAsEntry: () => ({ isDirectory: true }) },
    { kind: 'string', getAsFile: () => null },
  ]
  Object.assign(e, { dataTransfer: { types: [kind], dropEffect: 'move', items }, relatedTarget: null })
  at.dispatchEvent(e)
  return e
}
const el = () => document.body.appendChild(document.createElement('div'))

it('files are taken where they may be, and marked while they are over it', () => {
  const pane = el()
  const got: Dropped[] = []
  let can = true
  const off = takesFiles(pane, () => can, (d) => got.push(d))
  const over = drag('dragover', pane)
  expect([over.defaultPrevented, over.dataTransfer!.dropEffect, pane.className]).toEqual([true, 'copy', 'drop'])
  drag('dragleave', pane)
  expect(pane.className).toBe('')
  drag('dragover', pane)
  expect(drag('drop', pane).defaultPrevented).toBe(true)
  expect(pane.className).toBe('')
  expect(got.map((d) => [d.files.map((f) => f.name), [...d.folders].map((f) => f.name)])).toEqual([[['a', 'docs'], ['docs']]])
  // A text dragged within the page, a terminal with nothing in it, and one that is gone.
  expect(drag('dragover', pane, 'text/plain').defaultPrevented).toBe(false)
  can = false
  expect(drag('drop', pane).defaultPrevented).toBe(false)
  can = true
  off()
  drag('drop', pane)
  expect(got).toHaveLength(1)
})

it('a file dropped beside such a place never replaces the page', () => {
  guardDrops(window)
  const pane = el()
  takesFiles(pane, () => true, () => {})
  for (const type of ['dragover', 'drop']) {
    const beside = drag(type, el())
    expect([beside.defaultPrevented, beside.dataTransfer!.dropEffect]).toEqual([true, 'none'])
    expect(drag(type, el(), 'text/plain').defaultPrevented).toBe(false)
    const input = Object.assign(document.createElement('input'), { type: 'file' })
    document.body.append(input)
    expect(drag(type, input).defaultPrevented).toBe(false)
  }
  expect(drag('dragover', pane).dataTransfer!.dropEffect).toBe('copy')
})
