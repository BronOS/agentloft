import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { ASK_AFTER_MS } from './FolderField.tsx'
import { OpenProject } from './OpenProject.tsx'

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Folder on this computer' })

describe('Open a project', () => {
  it('in the desktop app: Choose… opens the system’s folder picker, and the folder chosen fills the field, still editable', async () => {
    const choose = vi.fn(async () => '/Users/me/code/harbor')
    renderInApp(<OpenProject open onClose={() => {}} onOpened={() => {}} justOpened={[]} choose={choose} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose…' })))
    expect(choose).toHaveBeenCalledTimes(1)
    expect(field().value).toBe('/Users/me/code/harbor')
    fireEvent.change(field(), { target: { value: '/Users/me/code/harbor/api' } })
    expect(field().value).toBe('/Users/me/code/harbor/api')
  })

  it('the picker closed without a folder leaves the field as it was', async () => {
    renderInApp(<OpenProject open onClose={() => {}} onOpened={() => {}} justOpened={[]} choose={async () => null} />)
    fireEvent.change(field(), { target: { value: '~/code' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose…' })))
    expect(field().value).toBe('~/code')
  })

  it('in a browser there is no Choose…: the path is typed', () => {
    renderInApp(<OpenProject open onClose={() => {}} onOpened={() => {}} justOpened={[]} choose={null} />)
    expect(screen.queryByRole('button', { name: 'Choose…' })).toBeNull()
    expect(field()).toBeTruthy()
  })
})

describe('Open a project: folders complete as the person types', () => {
  it('the field lists the folders under what is typed, and one taken is opened without its last slash', async () => {
    const list = vi.fn(async (path: string) => (path === '~/co' ? { folders: ['~/code'], more: false } : { folders: [], more: false }))
    const r = renderInApp(<OpenProject open onClose={() => {}} onOpened={() => {}} justOpened={[]} choose={null} list={list} />, {
      answer: (m) => (m === 'project.add' ? { id: 'p9', name: 'code', color: 'blue', open: true, folder: '/home/me/code' } : {}),
    })
    act(() => field().focus())
    fireEvent.change(field(), { target: { value: '~/co' } })
    await act(() => new Promise((res) => setTimeout(res, ASK_AFTER_MS + 30)))
    expect(screen.getByRole('option', { name: 'code' })).toBeTruthy()
    fireEvent.keyDown(field(), { key: 'Tab' })
    expect(field().value).toBe('~/code/')
    await act(async () => fireEvent.submit(field().form!))
    expect(r.calls.filter((c) => c.method === 'project.add').map((c) => c.params)).toEqual([{ folder: '~/code' }])
  })
})

describe('Open a project: the daemon lists the folders', () => {
  it('asks folders.list with the field as typed, once the typing pauses, and only once for one pause', async () => {
    const r = renderInApp(<OpenProject open onClose={() => {}} onOpened={() => {}} justOpened={[]} choose={null} />, {
      answer: (m, p) => (m === 'folders.list' && (p as { path: string }).path === '~/Pro' ? { folders: ['~/Projects'], more: false } : { folders: [], more: false }),
    })
    act(() => field().focus())
    fireEvent.change(field(), { target: { value: '~/Pro' } })
    await act(() => new Promise((res) => setTimeout(res, ASK_AFTER_MS * 3)))
    expect(screen.getByRole('option', { name: 'Projects' })).toBeTruthy()
    expect(r.calls.filter((c) => c.method === 'folders.list').map((c) => c.params)).toEqual([{ path: '~/Pro' }])
  })
})
