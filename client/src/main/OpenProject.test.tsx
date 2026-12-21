import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { OpenProject } from './dialogs.tsx'

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Folder on this computer' })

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
