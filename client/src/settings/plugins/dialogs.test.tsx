import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AddFolder } from './AddFolder.tsx'
import { AddGit } from './AddGit.tsx'
import { fakeApi, plugin } from './fixtures.ts'
import { GrantDialog } from './Grant.tsx'
import { Uninstall } from './Uninstall.tsx'

afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

describe('adding a plugin', () => {
  it('from a folder: the typed or chosen path is read by the daemon', async () => {
    const f = fakeApi()
    const got: unknown[] = []
    render(<AddFolder api={f.api} onStaged={(s) => void got.push(s)} onClose={() => {}} choose={async () => '/home/me/code/todo'} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose…' })))
    expect((screen.getByLabelText('Folder on this computer') as HTMLInputElement).value).toBe('/home/me/code/todo')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Read the folder' })))
    expect(f.calls).toEqual([['link', '/home/me/code/todo']])
    expect(got).toHaveLength(1)
  })

  it('from git: the daemon’s refusal is shown in its words, the client checks no address', async () => {
    const f = fakeApi({
      stage: async () => {
        throw Object.assign(new Error('only https:// addresses'), { code: 'refused' })
      },
    })
    render(<AddGit api={f.api} onStaged={() => {}} onClose={() => {}} url="git://example.com/x" tag="v1" />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Fetch' })))
    expect(f.calls).toEqual([['stage', { kind: 'git', url: 'git://example.com/x', tag: 'v1' }]])
    expect(screen.getByText(/only https:\/\/ addresses/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('from git: the fetched commit is the pin, and Cancel discards the stage', async () => {
    const f = fakeApi()
    let closed = 0
    render(<AddGit api={f.api} onStaged={() => {}} onClose={() => void closed++} url="https://github.com/x/r" tag="v0.8.0" />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Fetch' })))
    // Only what is so: the commit it installs. Nothing promises a check of the tag later, which is not built.
    expect(screen.getByText(/installs this commit/).textContent).toBe('agentloft installs this commit.')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(f.calls.at(-1)).toEqual(['discard', 'st1'])
    expect(closed).toBe(1)
  })
})

describe('a setting that grants', () => {
  it('shows the daemon’s words before saving, and saves only with the system’s approval in the app', async () => {
    vi.useFakeTimers()
    try {
      const f = fakeApi()
      let done = 0
      const asked: unknown[] = []
      render(
        <GrantDialog
          plugin="editor"
          pluginName="Editor"
          field="ls"
          value="gopls"
          shown="gopls"
          api={f.api}
          onDone={() => void done++}
          onClose={() => {}}
          confirm={async (w) => (asked.push(w), 'ap-2')}
        />,
      )
      await act(async () => {})
      expect(f.calls).toEqual([['grantPreview', 'editor', 'ls', 'gopls', undefined]])
      expect(screen.getByRole('listitem').textContent).toBe('Run gopls as you, outside the sandbox')
      act(() => void vi.advanceTimersByTime(1000))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Allow and save' })))
      expect(asked).toEqual([{ kind: 'settingsGrant', plugin: 'editor', key: 'ls', value: 'gopls' }])
      expect(f.calls.at(-1)).toEqual(['grant', 'editor', 'ls', 'gopls', undefined, 'ap-2'])
      expect(done).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('uninstall', () => {
  it('keeps data and sign-ins unless the box is ticked', async () => {
    const f = fakeApi()
    const done: boolean[] = []
    // Three secrets: two are sign-ins, one a secret setting; each counted as what it is.
    render(<Uninstall plugin={plugin({ data: { bytes: 14 * 1024 * 1024, secrets: 3, signIns: 2 } })} api={f.api} onDone={(d) => void done.push(d)} onClose={() => {}} />)
    expect(screen.getByText(/Otherwise kept: 2 sign-ins, 1 secret setting and 14 MB of data/)).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Uninstall' })))
    expect(f.calls).toEqual([['uninstall', 'reviewer', false]])
    expect(done).toEqual([false])
  })
})

