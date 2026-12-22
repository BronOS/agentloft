import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ASK_AFTER_MS, FolderField, sharedStart, type FolderList } from './FolderField.tsx'

afterEach(cleanup)

const pause = () => act(() => new Promise((r) => setTimeout(r, ASK_AFTER_MS + 30)))

/** The field in a form, as Open a project has it; what was submitted. */
function rig(list: ((path: string) => Promise<FolderList>) | null, start = '~/') {
  const submitted: string[] = []
  function Host() {
    const [v, setV] = useState(start)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submitted.push(v)
        }}
      >
        <label htmlFor="f">Folder on this computer</label>
        <FolderField id="f" value={v} onChange={setV} list={list} />
      </form>
    )
  }
  render(<Host />)
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Folder on this computer' })
  act(() => field.focus())
  return { field, submitted }
}
const options = () => screen.queryAllByRole('option').map((o) => o.textContent)
const answer = (folders: string[], more = false) => vi.fn(async (): Promise<FolderList> => ({ folders, more }))

describe('the folder field', () => {
  it('asks the daemon once the typing pauses, with what is typed, and shows each folder by its name', async () => {
    const list = answer(['~/Projects', '~/Pictures'])
    const { field } = rig(list)
    fireEvent.change(field, { target: { value: '~/P' } })
    fireEvent.change(field, { target: { value: '~/Pr' } })
    expect(list).not.toHaveBeenCalledWith('~/P')
    await pause()
    expect(list.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['~/Pr'])
    expect(options()).toEqual(['Projects', 'Pictures'])
    expect(field.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('listbox', { name: 'Folders' }).id).toBe(field.getAttribute('aria-controls'))
  })

  it('an answer to older typing is dropped', async () => {
    const answers: Record<string, (r: FolderList) => void> = {}
    const list = (path: string) => new Promise<FolderList>((r) => (answers[path] = r))
    const { field } = rig(list)
    fireEvent.change(field, { target: { value: '~/a' } })
    await pause()
    fireEvent.change(field, { target: { value: '~/b' } })
    await pause()
    await act(async () => answers['~/b']!({ folders: ['~/bin'], more: false }))
    await act(async () => answers['~/a']!({ folders: ['~/apps'], more: false }))
    expect(options()).toEqual(['bin'])
  })

  it('↓ and ↑ move the active folder; Enter takes it with a slash, and its own folders are asked for next', async () => {
    const list = vi.fn(async (p: string): Promise<FolderList> => (p === '~/' ? { folders: ['~/code', '~/docs'], more: false } : { folders: [], more: false }))
    const { field, submitted } = rig(list)
    await pause()
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: 'docs' }).getAttribute('aria-selected')).toBe('true')
    expect(field.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'docs' }).id)
    fireEvent.keyDown(field, { key: 'ArrowUp' })
    fireEvent.keyDown(field, { key: 'ArrowUp' })
    expect(field.getAttribute('aria-activedescendant')).toBeNull()
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false)
    expect(field.value).toBe('~/code/')
    expect(submitted).toEqual([])
    await pause()
    expect(list).toHaveBeenLastCalledWith('~/code/')
  })

  it('Enter with no folder active submits the form, as a field does', async () => {
    const { field, submitted } = rig(answer(['~/code']))
    await pause()
    fireEvent.submit(field.form!)
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true)
    expect(submitted).toEqual(['~/'])
  })

  it('Tab: one folder is taken; several complete as far as they agree; nothing further lets Tab move on', async () => {
    const one = rig(answer(['~/Projects']), '~/Pro')
    await pause()
    expect(fireEvent.keyDown(one.field, { key: 'Tab' })).toBe(false)
    expect(one.field.value).toBe('~/Projects/')
    cleanup()
    const two = rig(answer(['~/Projects', '~/Prototypes']), '~/p')
    await pause()
    expect(fireEvent.keyDown(two.field, { key: 'Tab' })).toBe(false)
    expect(two.field.value).toBe('~/Pro')
    await pause()
    expect(fireEvent.keyDown(two.field, { key: 'Tab' })).toBe(true)
    expect(two.field.value).toBe('~/Pro')
  })

  it('Tab with a folder active takes that one', async () => {
    const { field } = rig(answer(['~/Projects', '~/Prototypes']), '~/Pro')
    await pause()
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'Tab' })
    expect(field.value).toBe('~/Prototypes/')
  })

  it('with the list closed by Esc, Tab moves on and fills in nothing hidden', async () => {
    const { field } = rig(answer(['~/code']))
    await pause()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(fireEvent.keyDown(field, { key: 'Tab' })).toBe(true)
    expect(field.value).toBe('~/')
  })

  it('an answer that still holds the active folder keeps it active: Enter takes it, not what was typed', async () => {
    const answers: Record<string, (r: FolderList) => void> = {}
    const list = (path: string) => new Promise<FolderList>((r) => (answers[path] = r))
    const { field, submitted } = rig(list, '~/P')
    await pause()
    await act(async () => answers['~/P']!({ folders: ['~/Pictures', '~/Projects', '~/Prototypes'], more: false }))
    fireEvent.change(field, { target: { value: '~/Pr' } })
    // On the narrowed list, before the daemon's answer to "~/Pr".
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(field.getAttribute('aria-activedescendant')).not.toBeNull()
    await pause()
    await act(async () => answers['~/Pr']!({ folders: ['~/Projects', '~/Prototypes'], more: false }))
    expect(screen.getByRole('option', { selected: true }).textContent).toBe('Projects')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(field.value).toBe('~/Projects/')
    expect(submitted).toEqual([])
  })

  it('an answer without the active folder leaves none active', async () => {
    const answers: Record<string, (r: FolderList) => void> = {}
    const list = (path: string) => new Promise<FolderList>((r) => (answers[path] = r))
    const { field } = rig(list, '~/P')
    await pause()
    await act(async () => answers['~/P']!({ folders: ['~/Projects', '~/Prototypes'], more: false }))
    fireEvent.change(field, { target: { value: '~/Pr' } })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    await pause()
    await act(async () => answers['~/Pr']!({ folders: ['~/Prototypes'], more: false }))
    expect(field.getAttribute('aria-activedescendant')).toBeNull()
  })

  it('Esc closes the list and goes no further; with the list closed, Esc is the dialog’s', async () => {
    const { field } = rig(answer(['~/code']))
    await pause()
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(field.getAttribute('aria-expanded')).toBe('false')
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(true)
    // ↓ opens it again.
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(options()).toEqual(['code'])
  })

  it('a click takes a folder, and the field keeps the focus', async () => {
    const { field } = rig(answer(['~/code', '~/docs']))
    await pause()
    const docs = screen.getByRole('option', { name: 'docs' })
    expect(fireEvent.pointerDown(docs)).toBe(false)
    fireEvent.click(docs)
    expect(field.value).toBe('~/docs/')
    expect(document.activeElement).toBe(field)
  })

  it('a press elsewhere keeps the list until it is over: what was pressed stays under the pointer', async () => {
    const { field } = rig(answer(['~/Projects', '~/Pictures']))
    fireEvent.change(field, { target: { value: '~/P' } })
    await pause()
    expect(options()).toEqual(['Projects', 'Pictures'])
    // The press takes the focus before its click: the list closing then would move the button away from the pointer.
    fireEvent.pointerDown(document.body)
    act(() => field.blur())
    expect(options()).toEqual(['Projects', 'Pictures'])
    fireEvent.pointerUp(document.body)
    await act(() => new Promise((r) => setTimeout(r, 0)))
    expect(options()).toEqual([])
    // With no press, leaving the field closes the list at once.
    act(() => field.focus())
    await pause()
    expect(options()).toEqual(['Projects', 'Pictures'])
    act(() => field.blur())
    expect(options()).toEqual([])
  })

  it('typed further in the same folder: the last folders, narrowed, until the next answer', async () => {
    const { field } = rig(answer(['~/Projects', '~/Pictures', '~/code']))
    await pause()
    fireEvent.change(field, { target: { value: '~/pr' } })
    expect(options()).toEqual(['Projects'])
  })

  it('a cut list says there are more', async () => {
    rig(answer(['~/a1', '~/a2'], true))
    await pause()
    expect(screen.getByText('More folders: type more of the name.')).toBeTruthy()
  })

  it('a list that fails, or no daemon to ask, leaves a plain field', async () => {
    rig(vi.fn(async () => Promise.reject(new Error('refused'))))
    await pause()
    expect(screen.queryByRole('listbox')).toBeNull()
    cleanup()
    rig(null)
    await pause()
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})

describe('sharedStart', () => {
  it('is the start the folders share, as the first spells it', () => {
    expect(sharedStart(['~/Projects', '~/Prototypes'])).toBe('~/Pro')
    expect(sharedStart(['~/Projects', '~/projections'])).toBe('~/Project')
    expect(sharedStart(['~/a'])).toBe('~/a')
    expect(sharedStart([])).toBe('')
  })
})
