import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { takeWanted } from '../../plugins/wanted.ts'
import { currentRoute, navigate, resetRouter } from '../../router.ts'
import { Discover, DiscoverDetail } from './Discover.tsx'
import { fakeApi, plugin } from './fixtures.ts'
import { Installed } from './Installed.tsx'
import { PluginPage } from './PluginPage.tsx'
import type { PluginApi } from './shapes.ts'

afterEach(() => {
  cleanup()
  resetRouter()
})
/** A popover opening or closing, as a browser says it (happy-dom has no popovers). */
function setOpen(el: HTMLElement, open: boolean) {
  if (el.hasAttribute('data-open') === open) return
  el.toggleAttribute('data-open', open)
  el.dispatchEvent(Object.assign(new Event('toggle'), { newState: open ? 'open' : 'closed' }))
}
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLElement.prototype.togglePopover ??= function (this: HTMLElement) {
    setOpen(this, !this.hasAttribute('data-open'))
    return this.hasAttribute('data-open')
  }
  HTMLElement.prototype.hidePopover ??= function (this: HTMLElement) {
    setOpen(this, false)
  }
})

const project = { id: 'p1', name: 'harbor' }
const projects = [{ id: 'p1' }, { id: 'p2' }]
const envOf = (api: PluginApi) => ({ api, project, projects })
const settle = () => act(async () => {})

const newer = (id: string) => plugin({ id, name: id, update: { version: '0.9.0' } })

describe('Installed', () => {
  it('a plugin’s switch turns it on or off in this project', async () => {
    const f = fakeApi()
    render(<Installed plugins={[plugin({ on: [] })]} env={envOf(f.api)} trusted />)
    fireEvent.click(screen.getByRole('switch', { name: 'Reviewer on in harbor' }))
    await settle()
    expect(f.calls).toEqual([['enable', 'reviewer', 'p1', true]])
  })

  it('add_folder_is_disabled_off_the_trusted_device', () => {
    const f = fakeApi()
    render(<Installed plugins={[]} env={envOf(f.api)} trusted={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const item = screen.getByRole('menuitem', { name: /From a folder on this computer/, hidden: true }) as HTMLButtonElement
    expect(item.disabled).toBe(true)
    // Where it can be done, in words true on any computer.
    expect(item.textContent).toContain('In the desktop app, or aloft plugin link')
    expect(item.textContent).not.toMatch(/Mac/)
    cleanup()
    render(<Installed plugins={[]} env={envOf(f.api)} trusted />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((screen.getByRole('menuitem', { name: /From a folder on this computer/, hidden: true }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an update is reviewed in core’s approval', async () => {
    const f = fakeApi()
    render(<Installed plugins={[plugin({ update: { version: '0.9.0' } })]} env={envOf(f.api)} trusted />)
    expect(screen.getByText('Update ready: Reviewer 0.9.0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update…' }))
    await settle()
    expect(f.calls).toEqual([['stage', { kind: 'update', plugin: 'reviewer' }]])
    expect(screen.getByRole('heading', { name: 'Install Reviewer?' })).toBeTruthy()
  })

  it('Update all is offered from two updates on, and is then the one first button', () => {
    const { rerender } = render(<Installed plugins={[newer('a'), plugin()]} env={envOf(fakeApi().api)} trusted />)
    expect(screen.queryByRole('button', { name: 'Update all…' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Update…' }).className).toContain('al-primary')
    rerender(<Installed plugins={[newer('a'), newer('b'), plugin()]} env={envOf(fakeApi().api)} trusted />)
    expect(screen.getByText('2 plugins have an update')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Update all…' }).className).toContain('al-primary')
    for (const b of screen.getAllByRole('button', { name: 'Update…' })) expect(b.className).not.toContain('al-primary')
  })

  it('Check for updates fetches the index, and says what it found', async () => {
    const f = fakeApi()
    const page = (update?: { version: string }) => <Installed plugins={[plugin(update ? { update } : {})]} env={envOf(f.api)} trusted />
    const { rerender } = render(page())
    const words = document.querySelector('.phead output')!
    expect(words.textContent).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    // The button keeps its words, and so its width: how it goes is said beside it, where a screen reader hears it.
    expect(words.textContent).toBe('Checking…')
    expect(screen.getByRole('button', { name: 'Check for updates' }).getAttribute('aria-disabled')).toBe('true')
    await settle()
    expect(f.calls).toEqual([['indexList', true]])
    expect(screen.getByText('No updates.')).toBeTruthy()
    rerender(page({ version: '0.9.0' }))
    expect(screen.getByText('1 update is ready.')).toBeTruthy()
  })

  it('a moved tag says the old commit keeps running', () => {
    render(<Installed plugins={[plugin({ tagMoved: { commit: '9f00aa1' } })]} env={envOf(fakeApi().api)} trusted />)
    expect(screen.getByText('The tag v0.8.0 moved')).toBeTruthy()
    expect(screen.getByText(/You installed it at 4e1d9b2, and that is what keeps running/)).toBeTruthy()
  })
})

describe('Discover', () => {
  it('lists what is not installed, and says what is hidden and why', async () => {
    const f = fakeApi()
    render(<Discover plugins={[plugin({ id: 'mail', name: 'Mail' })]} env={envOf(f.api)} />)
    await settle()
    expect(screen.getByRole('button', { name: /Field notes/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Mail/ })).toBeNull()
    expect(screen.getByText(/1 plugin is hidden because it needs a newer agentloft \(Legacy sync needs 0.4.3\)/)).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search plugins' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No plugin matches')).toBeTruthy()
  })

  it('Install stages the plugin from the index, then core’s approval reads its own manifest', async () => {
    const f = fakeApi()
    render(<DiscoverDetail id="notes" env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await settle()
    expect(f.calls).toEqual([['indexList', undefined], ['stage', { kind: 'index', id: 'notes' }]].map((c) => c.filter((x) => x !== undefined)))
    expect(screen.getByRole('heading', { name: 'Install Reviewer?' })).toBeTruthy()
  })
})

describe('the plugin index', () => {
  it('Change… saves the address, then Discover reads the index again from it', async () => {
    const f = fakeApi()
    render(<Discover plugins={[]} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Change…' }))
    const field = screen.getByLabelText('Git repository') as HTMLInputElement
    expect(field.value).toBe('https://github.com/BronOS/agentloft-plugins')
    const use = screen.getByRole('button', { name: 'Use this index' }) as HTMLButtonElement
    expect(use.disabled).toBe(true)
    fireEvent.change(field, { target: { value: ' https://github.com/me/plugins ' } })
    fireEvent.click(use)
    await settle()
    expect(f.calls.slice(1)).toEqual([
      ['setIndex', 'https://github.com/me/plugins'],
      ['indexList', true],
    ])
    expect(screen.queryByLabelText('Git repository')).toBeNull()
  })

  it('an address the daemon refuses keeps the dialog open, with its words', async () => {
    const f = fakeApi({ setIndex: async () => Promise.reject(new Error('not a public git repository')) })
    render(<Discover plugins={[]} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Change…' }))
    fireEvent.change(screen.getByLabelText('Git repository'), { target: { value: 'ssh://x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use this index' }))
    await settle()
    expect(screen.getByText('not a public git repository')).toBeTruthy()
    expect(screen.getByLabelText('Git repository')).toBeTruthy()
  })

  it('Check now fetches it again, once at a time, and what was typed stays', async () => {
    const f = fakeApi()
    const first = f.api.indexList
    let answer!: (i: Awaited<ReturnType<PluginApi['indexList']>>) => void
    let asked = 0
    const api = { ...f.api, indexList: (again?: boolean) => (again ? (asked++, new Promise<Awaited<ReturnType<PluginApi['indexList']>>>((r) => (answer = r))) : first()) }
    render(<Discover plugins={[]} env={envOf(api)} />)
    await settle()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'notes' } })
    const button = screen.getByRole('button', { name: 'Check now' })
    button.focus()
    fireEvent.click(button)
    fireEvent.click(button)
    expect(asked).toBe(1)
    expect(button.textContent).toBe('Checking…')
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('status').textContent).toBe('Checking the plugin index')
    const was = await first()
    answer({ ...was, entries: [...was.entries, { ...was.entries[0]!, id: 'more' as never, name: 'More notes' }] })
    await settle()
    expect(screen.getByRole('button', { name: /More notes/ })).toBeTruthy()
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('notes')
    expect(screen.getByRole('status').textContent).toContain('is checked')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check now' }))
  })

  it('a check that fails keeps the list and says why', async () => {
    const f = fakeApi()
    const first = f.api.indexList
    render(<Discover plugins={[]} env={envOf({ ...f.api, indexList: (again?: boolean) => (again ? Promise.reject(new Error('It did not answer in time.')) : first()) })} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('It did not answer in time. The list below is the one from before.')
    expect(screen.getByRole('button', { name: /Field notes/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check now' }).getAttribute('aria-disabled')).toBe('false')
  })

  it('a search for an installed plugin says so, with the way to its page', async () => {
    render(<Discover plugins={[plugin({ id: 'team', name: 'Team' })]} env={envOf(fakeApi().api)} />)
    await settle()
    expect(screen.queryByRole('link', { name: 'Team' })).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'team' } })
    expect(screen.getByText(/is installed\./)).toBeTruthy()
    expect(screen.queryByText('No plugin matches')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'Team' }))
    expect(currentRoute()).toMatchObject({ page: 'settings', section: 'plugin', sub: 'team' })
  })

  it('an index that cannot be read can still be changed', async () => {
    const f = fakeApi({ indexList: async () => Promise.reject(new Error('the index could not be fetched')) })
    render(<Discover plugins={[]} env={envOf(f.api)} saved="https://example.org/plugins.git" />)
    await settle()
    expect(screen.queryByRole('searchbox', { name: 'Search plugins' }), 'nothing to search yet').toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Change the index…' }))
    // The address it tried, from the settings: no index was read to name it.
    expect((screen.getByLabelText('Git repository') as HTMLInputElement).value).toBe('https://example.org/plugins.git')
  })
})

describe('a plugin’s page', () => {
  const setup = [
    { id: 'connect', title: 'Connect an account', text: 'It signs in through your browser.', button: 'Connect…' },
    { id: 'pick', title: 'Pick a calendar', text: 'Which one it shows.', button: 'Pick…' },
  ]

  it('a_setup_button_calls_plugin_setup, and no_sign_in_dialog_is_drawn: the plugin signs in itself', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin({ setup, setupCheck: true })} env={envOf(f.api)} />)
    await settle()
    const check = screen.getByRole('button', { name: 'Run the check' }) as HTMLButtonElement
    expect(check.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Connect…' }))
    await settle()
    expect(f.calls).toContainEqual(['setup', 'reviewer', 'connect', 'p1'])
    expect(document.querySelector('dialog[open]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pick…' }))
    await settle()
    fireEvent.click(check)
    await settle()
    expect(f.calls).toContainEqual(['check', 'reviewer', 'p1'])
    expect(screen.getByText('It works.')).toBeTruthy()
  })

  it('a plugin with no steps that answers the check shows "Check it works", ready to run', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin({ setupCheck: true })} env={envOf(f.api)} />)
    await settle()
    expect(screen.getByText('Check it works')).toBeTruthy()
    const check = screen.getByRole('button', { name: 'Run the check' }) as HTMLButtonElement
    expect(check.disabled).toBe(false)
    fireEvent.click(check)
    await settle()
    expect(f.calls).toContainEqual(['check', 'reviewer', 'p1'])
  })

  it('steps without a check: no "Check it works" (the plugin would not answer it)', async () => {
    render(<PluginPage p={plugin({ setup })} env={envOf(fakeApi().api)} />)
    await settle()
    expect(screen.getByRole('button', { name: 'Connect…' })).toBeTruthy()
    expect(screen.queryByText('Check it works')).toBeNull()
  })

  it('draws its settings from its fields; a program is a grant, asked before it is saved', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('switch', { name: 'Show unread only' }))
    await settle()
    expect(f.calls).toContainEqual(['settingsSet', 'reviewer', 'unread', false, undefined])
    const ls = screen.getByLabelText('Language server') as HTMLInputElement
    expect(ls.value).toBe('gopls')
    fireEvent.change(ls, { target: { value: 'rust-analyzer' } })
    expect(f.calls.some((c) => c[0] === 'settingsSet' && c[2] === 'ls')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save…' }))
    await settle()
    expect(f.calls).toContainEqual(['grantPreview', 'reviewer', 'ls', 'rust-analyzer', undefined])
    expect(screen.getByRole('heading', { name: 'Let Reviewer use rust-analyzer?' })).toBeTruthy()
  })

  it('a folder says what it takes: a full path, or one under the home folder', async () => {
    const f = fakeApi({ settingsGet: async () => ({ fields: [{ key: 'repo', label: 'Repository', type: 'folder', perProject: false, value: '' }] }) })
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    expect((screen.getByLabelText('Repository') as HTMLInputElement).placeholder).toBe('a full path, or ~/…')
  })

  it('an argv is one item a line, and saving it is a grant, asked first', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    const args = screen.getByLabelText('Extra arguments') as HTMLTextAreaElement
    fireEvent.change(args, { target: { value: '--fast\n\n --quiet ' } })
    fireEvent.blur(args)
    await settle()
    expect(f.calls.some((c) => c[0] === 'settingsSet' || c[0] === 'grant')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save…' }))
    await settle()
    expect(f.calls).toContainEqual(['grantPreview', 'reviewer', 'args', ['--fast', '--quiet'], undefined])
  })

  it('a secret shows only that it is set; a list is rows of its own fields', async () => {
    const f = fakeApi({
      settingsGet: async () => ({
        fields: [
          { key: 'port', label: 'Port', type: 'integer', perProject: false, value: 8080 },
          { key: 'token', label: 'API token', type: 'secret', perProject: false, set: true },
          {
            key: 'repos',
            label: 'Repositories',
            type: 'list',
            perProject: false,
            of: [
              { key: 'name', label: 'Name', type: 'string', perProject: false },
              { key: 'watch', label: 'Watch', type: 'boolean', perProject: false },
            ],
            value: [{ name: 'api', watch: true }],
          },
        ],
      }),
    })
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    expect((screen.getByLabelText('Port') as HTMLInputElement).value).toBe('8080')
    const token = screen.getByLabelText('API token') as HTMLInputElement
    expect(token.value).toBe('')
    expect(token.placeholder).toBe('Saved')
    expect((screen.getByRole('textbox', { name: 'Name, row 1' }) as HTMLInputElement).value).toBe('api')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await settle()
    expect(f.calls).toContainEqual(['settingsSet', 'reviewer', 'repos', [{ name: 'api', watch: true }, { name: '', watch: false }], undefined])
  })

  it('a per-project value can go back to the all-projects one', async () => {
    const f = fakeApi({
      settingsGet: async (_p, where) => ({
        fields: [
          { key: 'base', label: 'Base branch', type: 'choice', options: [{ id: 'main', label: 'main' }, { id: 'develop', label: 'develop' }], perProject: true, value: where ? 'develop' : 'main' },
        ],
      }),
    })
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    expect(screen.getByText('harbor only')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use the all-projects value (main)' }))
    await settle()
    expect(f.calls).toContainEqual(['settingsSet', 'reviewer', 'base', null, 'p1'])
  })

  it('what is typed right after "Set for harbor only" is saved for harbor, before the reload says so', async () => {
    // The project's own value lands only when its save answers; until then the page has the all-projects values.
    const landing: (() => void)[] = []
    let here: string | undefined
    const f = fakeApi({
      settingsGet: async (_p, where) => ({
        fields: [{ key: 'greeting', label: 'Greeting', type: 'string', perProject: true, value: where ? (here ?? 'hello') : 'hello' }],
      }),
      settingsSet: (_p, _k, v, where) =>
        new Promise<void>((ok) => {
          landing.push(() => {
            if (where) here = v as string
            ok()
          })
        }),
    })
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Set for harbor only' }))
    expect(screen.getByText('harbor only')).toBeTruthy()
    const greeting = screen.getByLabelText('Greeting') as HTMLInputElement
    fireEvent.change(greeting, { target: { value: 'ahoy' } })
    fireEvent.blur(greeting)
    expect(f.calls.filter((c) => c[0] === 'settingsSet')).toEqual([
      ['settingsSet', 'reviewer', 'greeting', 'hello', 'p1'],
      ['settingsSet', 'reviewer', 'greeting', 'ahoy', 'p1'],
    ])
    for (const land of landing) land()
    await settle()
  })

  it('one that comes with agentloft can be turned off everywhere, new projects included, and on again', async () => {
    const f = fakeApi()
    const { rerender } = render(<PluginPage p={plugin({ newProjects: true })} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Turn off everywhere' }))
    rerender(<PluginPage p={plugin({ newProjects: false, on: [] })} env={envOf(f.api)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Turn on everywhere' }))
    await settle()
    expect(f.calls.filter((c) => c[0] === 'enable')).toEqual([
      ['enable', 'reviewer', null, false],
      ['enable', 'reviewer', null, true],
    ])
    rerender(<PluginPage p={plugin()} env={envOf(f.api)} />)
    expect(screen.queryByRole('button', { name: /everywhere/ })).toBeNull()
  })

  it('says where one that comes with agentloft is on as it is, project by project', async () => {
    const f = fakeApi()
    const { rerender } = render(<PluginPage p={plugin({ newProjects: true, on: projects.map((x) => x.id) })} env={envOf(f.api)} />)
    await settle()
    const said = (over: Parameters<typeof plugin>[0]) => {
      rerender(<PluginPage p={plugin(over)} env={envOf(f.api)} />)
      const row = screen.getByText('Every project').closest('.al-set-row')!
      return [row.querySelector('small')!.textContent, ...[...row.querySelectorAll('button')].map((b) => b.textContent)]
    }
    const all = projects.map((x) => x.id)
    expect(said({ newProjects: true, on: all })).toEqual(['It comes with agentloft and is on in every project, new ones too.', 'Turn off everywhere'])
    expect(said({ newProjects: true, on: all.slice(1) })).toEqual([
      `On in ${all.length - 1} of ${all.length} projects. A new project gets it too.`,
      'Turn off everywhere',
      'Turn on everywhere',
    ])
    expect(said({ newProjects: false, on: all.slice(0, 1) })).toEqual([`On in 1 of ${all.length} projects. A new project does not get it.`, 'Turn off everywhere', 'Turn on everywhere'])
    expect(said({ newProjects: false, on: [] })).toEqual(['Turned off everywhere: a new project does not get it.', 'Turn on everywhere'])
  })

  it('showing an aware plugin to guests asks the system too, in the desktop app', async () => {
    const f = fakeApi()
    const asked: unknown[] = []
    render(<PluginPage p={plugin({ guestAware: true })} env={envOf(f.api)} confirm={async (w) => (asked.push(w), 'ap-3')} />)
    await settle()
    fireEvent.click(screen.getByRole('switch', { name: 'Guests see it in harbor' }))
    await settle()
    expect(asked).toEqual([{ kind: 'visibility', plugin: 'reviewer', project: 'p1' }])
    expect(f.calls).toContainEqual(['visibility', 'reviewer', 'p1', true, 'ap-3'])
  })

  it('shown to guests but held back by plugins they cannot see: the row names them', async () => {
    const provider = plugin({ id: 'test.provider', name: 'Test provider' })
    const held = plugin({ guestAware: true, guests: ['p1'], guestsHeldBy: [{ project: 'p2', by: ['other'] }, { project: 'p1', by: ['test.provider', 'gone'] }] })
    render(<PluginPage p={held} env={envOf(fakeApi().api)} plugins={[provider, held]} />)
    await settle()
    const row = screen.getByRole('switch', { name: 'Guests see it in harbor' }).closest('.al-set-row')!
    // This project's entry only; a plugin no longer listed is named by its id.
    expect(row.textContent).toContain('Guests see it only when Test provider and gone are shown to them too.')
    expect(row.textContent).not.toContain('other')
    expect(screen.getByRole('link', { name: 'Test provider' }).getAttribute('href')).toBe('/settings/plugin/test.provider')
    cleanup()
    // Nothing holds it back here: the usual words.
    render(<PluginPage p={plugin({ guestAware: true, guests: ['p1'], guestsHeldBy: [{ project: 'p2', by: ['other'] }] })} env={envOf(fakeApi().api)} plugins={[]} />)
    await settle()
    expect(screen.queryByText(/only when/)).toBeNull()
  })

  it('its permissions are the daemon’s words, and its log is its own', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin({ grants: [{ key: 'ls', value: 'gopls' }] })} env={envOf(f.api)} />)
    await settle()
    const perms = document.getElementById('permissions')!
    expect(perms.querySelectorAll('li')).toHaveLength(4)
    expect(perms.textContent).toContain('Also, from its settings: gopls.')
    expect(screen.getByRole('region', { name: 'Log' }).textContent).toContain('ready in 21 ms')
  })

  it('says which file types an update added, and that they take nothing over', async () => {
    render(<PluginPage p={plugin({ updateTypes: ['.d.ts', 'package.json'] })} env={envOf(fakeApi().api)} />)
    await settle()
    expect(document.getElementById('permissions')!.textContent).toContain('An update added file types: .d.ts, package.json. Such files open with Reviewer only if no other plugin and no choice of yours is for them.')
    cleanup()
    render(<PluginPage p={plugin()} env={envOf(fakeApi().api)} />)
    await settle()
    expect(screen.queryByText(/An update added/)).toBeNull()
  })

  it('Uninstall… asks, then goes back to the list', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall…' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Uninstall' })))
    expect(f.calls).toContainEqual(['uninstall', 'reviewer', false])
    expect(currentRoute()).toEqual({ page: 'settings', section: 'plugins' })
  })
})

const bundled = () => plugin({ id: 'agentloft.codex', name: 'Codex', source: { kind: 'bundled', path: '/b/agentloft.codex' } })

describe('a bundled plugin', () => {

  it('is marked Bundled in the list', () => {
    const f = fakeApi()
    render(<Installed plugins={[bundled(), plugin()]} env={envOf(f.api)} trusted />)
    const chips = screen.getAllByText('Bundled')
    expect(chips).toHaveLength(1)
    expect(chips[0]!.getAttribute('title')).toBe('Comes with agentloft: it can be turned off, not removed')
  })

  it('its page has no Uninstall, and says why', async () => {
    const f = fakeApi()
    render(<PluginPage p={bundled()} env={envOf(f.api)} />)
    await settle()
    expect(screen.queryByRole('button', { name: 'Uninstall…' })).toBeNull()
    expect(screen.getByText('Bundled: cannot be removed')).toBeTruthy()
  })

  it('another plugin’s page keeps Uninstall', async () => {
    const f = fakeApi()
    render(<PluginPage p={plugin()} env={envOf(f.api)} />)
    await settle()
    expect(screen.getByRole('button', { name: 'Uninstall…' })).toBeTruthy()
  })
})

describe('an adapter plugin’s page', () => {
  it('points at its agent in Settings › Agents, with the agent’s state', async () => {
    const f = fakeApi()
    const agents = [{ id: 'codex', plugin: 'agentloft.codex', label: 'Codex', mark: 'X', state: 'notSignedIn', refuses: [], isolated: true, replies: true, models: [], efforts: [] }]
    renderInApp(<PluginPage p={plugin({ id: 'agentloft.codex', name: 'Codex', source: { kind: 'bundled', path: '/b' } })} env={envOf(f.api)} />, {
      live: true,
      settings: {} as never,
      answer: (m) => (m === 'agents.list' ? { agents } : undefined),
    })
    await settle()
    const group = screen.getByRole('region', { name: 'Its agent' })
    expect(group.textContent).toContain('Codex')
    expect(group.textContent).toContain('Not signed in')
    fireEvent.click(screen.getByRole('link', { name: 'Settings › Agents' }))
    expect(currentRoute()).toEqual({ page: 'settings', section: 'agents', sub: 'codex' })
  })

  it('a plugin with no agent has no such row', async () => {
    const f = fakeApi()
    renderInApp(<PluginPage p={plugin()} env={envOf(f.api)} />, { live: true, settings: {} as never, answer: (m) => (m === 'agents.list' ? { agents: [] } : undefined) })
    await settle()
    expect(screen.queryByRole('region', { name: 'Its agent' })).toBeNull()
  })
})

describe('a bundled plugin not approved yet', () => {
  const waiting = [{ id: 'agentloft.reply', name: 'Latest reply', version: '1.0.0' }]

  it('has a line in the list, with Review and approve, which stages it from the bundled folder', async () => {
    const f = fakeApi({ bundled: async () => waiting })
    render(<Installed plugins={[plugin()]} env={envOf(f.api)} trusted />)
    await settle()
    const row = screen.getByText('Latest reply').closest('.pl-item') as HTMLElement
    expect(row.textContent).toContain('Bundled, not approved yet')
    fireEvent.click(screen.getByRole('button', { name: 'Review and approve Latest reply…' }))
    await settle()
    expect(f.calls).toContainEqual(['stage', { kind: 'bundled', id: 'agentloft.reply' }])
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('has no line when nothing waits', async () => {
    const f = fakeApi()
    render(<Installed plugins={[plugin()]} env={envOf(f.api)} trusted />)
    await settle()
    expect(screen.queryByText('Bundled, not approved yet')).toBeNull()
  })
})

/** The part of a plugin's page that lists its panels. */
const page = () => document.querySelector<HTMLElement>('section[aria-label="Panels"]')

describe('a plugin’s panels', () => {
  const panels = [
    { view: 'board', title: 'Team dashboard' },
    { view: 'side', title: 'Notes' },
  ]

  it('each is listed with where it is, and Show opens it in this project’s window', async () => {
    navigate({ page: 'main', project: 'p1', terminal: 4 })
    navigate({ page: 'settings', section: 'plugin', sub: 'reviewer' })
    const f = fakeApi({ openPanel: async () => 12 })
    render(<PluginPage p={plugin({ panels })} env={envOf(f.api)} panelAt={(v) => (v === 'board' ? 'bottom' : null)} />)
    await settle()
    expect(page()!.textContent).toContain('Its button is at the bottom of harbor’s window.')
    expect(page()!.textContent).toContain('Closed in harbor. Show brings it back.')
    fireEvent.click(screen.getByRole('button', { name: 'Show Notes' }))
    await settle()
    expect(f.calls).toContainEqual(['openPanel', 'reviewer', 'p1', 'side'])
    // Back on the tab the person came from, and the window shows it once.
    expect(currentRoute()).toEqual({ page: 'main', project: 'p1', terminal: 4 })
    expect([takeWanted('p2'), takeWanted('p1'), takeWanted('p1')]).toEqual([null, 12, null])
  })

  it('refused, the page stays', async () => {
    navigate({ page: 'settings', section: 'plugin', sub: 'reviewer' })
    const f = fakeApi({ openPanel: async () => Promise.reject(new Error('the plugin is off in this project')) })
    render(<PluginPage p={plugin({ panels })} env={envOf(f.api)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Show Notes' }))
    await settle()
    expect(currentRoute().page).toBe('settings')
    expect(takeWanted('p1')).toBeNull()
  })

  it('none are listed where the plugin is off or revoked, with no project, or for a plugin without a panel', () => {
    const f = fakeApi()
    const { rerender } = render(<PluginPage p={plugin({ panels, on: ['p2'] })} env={envOf(f.api)} />)
    expect(page()).toBeNull()
    rerender(<PluginPage p={plugin({ panels, state: 'revoked' })} env={envOf(f.api)} />)
    expect(page()).toBeNull()
    rerender(<PluginPage p={plugin({ panels })} env={{ ...envOf(f.api), project: null }} />)
    expect(page()).toBeNull()
    rerender(<PluginPage p={plugin()} env={envOf(f.api)} />)
    expect(page()).toBeNull()
    rerender(<PluginPage p={plugin({ panels })} env={envOf(f.api)} />)
    expect(page()).not.toBeNull()
  })
})
