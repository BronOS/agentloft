import type { Bridge } from '@agentloft/sdk/bridge.ts'
import type { NetworkInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Network, stateLine } from './Network.tsx'

afterEach(cleanup)

const info: NetworkInfo = {
  installId: '0'.repeat(32),
  computer: 'studio',
  settings: { listen: '127.0.0.1', port: 7433, allow: '', publicUrl: '' },
  state: { kind: 'listening' },
  addresses: [{ ip: '10.0.0.24', name: 'ens18' }],
  links: 'http://localhost:7433',
  portFixed: false,
}

const at = (settings: Partial<NetworkInfo['settings']>, state: NetworkInfo['state']) => stateLine({ ...info, settings: { ...info.settings, ...settings }, state })

type Answers = Record<string, unknown>

/** The page, read; `trusted`: on the daemon's own computer. */
async function open(o: { info?: NetworkInfo; trusted?: boolean; app?: Bridge | null; answers?: Answers } = {}) {
  const r = renderInApp(<Network app={o.app ?? null} />, {
    live: true,
    answer: (m, p) => {
      if (m === 'network.get') return o.info ?? info
      if (o.answers && m in o.answers) return o.answers[m]
      if (m === 'network.check') return { problems: [], settings: (p as { settings: unknown }).settings, command: 'aloft remote set --public-url https://example.com' }
      if (m === 'network.set') return { ...info, settings: (p as { settings: NetworkInfo['settings'] }).settings }
      return {}
    },
  })
  r.update((m) => ({ ...m, me: { kind: 'owner', device: 'd1', trusted: o.trusted ?? false } }))
  await act(async () => {})
  return r
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const save = () => act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value

describe('Settings › Network', () => {
  it('shows the four fields and what the daemon listens on; Reset only when there is something to reset', async () => {
    await open()
    expect([value('Listen address'), value('Port'), value('Allowed IPs'), value('Public URL')]).toEqual(['127.0.0.1', '7433', '', ''])
    expect(screen.getByText('Listening on 127.0.0.1:7433.')).toBeTruthy()
    expect(screen.getByText('Empty: links start with http://localhost:7433')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reset to localhost only' })).toBeNull()
  })

  it('the state in words', () => {
    expect(at({ listen: '100.64.0.7' }, { kind: 'waiting' })).toBe('Waiting for 100.64.0.7. Listening on localhost:7433 meanwhile.')
    expect(at({ listen: '::1' }, { kind: 'listening' })).toBe('Listening on [::1]:7433.')
    expect(at({ listen: '10.0.0.24' }, { kind: 'failed', why: 'Could not listen on 10.0.0.24: another program uses the port.' })).toBe(
      'Could not listen on 10.0.0.24: another program uses the port. Listening on localhost:7433 meanwhile.',
    )
  })

  it('wrong values stay in the form with their reason, and the first one takes the focus', async () => {
    const { calls } = await open({
      trusted: true,
      answers: { 'network.check': { settings: info.settings, command: null, problems: [{ field: 'publicUrl', message: 'Leave out the path: https://example.com' }, { field: 'allow', message: '10.0.0/8 is not an address or a range.' }] } },
    })
    type('Allowed IPs', '10.0.0/8')
    type('Public URL', 'https://example.com/app')
    await save()
    const allow = screen.getByLabelText('Allowed IPs')
    expect(document.activeElement).toBe(allow)
    expect(allow.getAttribute('aria-invalid')).toBe('true')
    const [error] = allow.getAttribute('aria-describedby')!.split(' ')
    expect(document.getElementById(error!)?.textContent).toBe('10.0.0/8 is not an address or a range.')
    expect(value('Public URL')).toBe('https://example.com/app')
    expect(calls.some((c) => c.method === 'network.set')).toBe(false)
    // Typing in a field clears its own error only.
    type('Allowed IPs', '10.0.0.0/8')
    expect(allow.getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByLabelText('Public URL').getAttribute('aria-invalid')).toBe('true')
  })

  it('a port that is no port is said before the daemon is asked', async () => {
    const { calls } = await open({ trusted: true })
    type('Port', '99999')
    await save()
    expect(screen.getByText('A port is a number from 1 to 65535.')).toBeTruthy()
    expect(calls.some((c) => c.method === 'network.check')).toBe(false)
  })

  it('a browser gets the command to run, and changes nothing', async () => {
    const { calls } = await open()
    type('Public URL', 'https://example.com')
    await save()
    const dialog = screen.getByRole('dialog', { name: 'Finish in a terminal' })
    expect(within(dialog).getByText('aloft remote set --public-url https://example.com')).toBeTruthy()
    expect(calls.some((c) => c.method === 'network.set')).toBe(false)
  })

  it('the app asks with the system’s dialog for exactly these values; a no keeps the form', async () => {
    const answers: (string | null)[] = [null, 'approval-1']
    const confirmWiden = vi.fn(async () => answers.shift() ?? null)
    const { calls } = await open({ trusted: true, app: { platform: 'linux', confirmWiden } as unknown as Bridge, answers: { 'network.test': { kind: 'works', message: 'Works: agentloft answered there.' } } })
    type('Public URL', 'https://example.com')
    await save()
    const settings = { ...info.settings, publicUrl: 'https://example.com' }
    expect(confirmWiden).toHaveBeenCalledWith({ kind: 'network', was: info.settings, settings })
    expect(calls.some((c) => c.method === 'network.set')).toBe(false)
    expect(value('Public URL')).toBe('https://example.com')
    await save()
    expect(calls).toContainEqual({ method: 'network.set', params: { settings, approval: 'approval-1' } })
    // A saved public URL is tested at once.
    expect(screen.getByText('Works: agentloft answered there.')).toBeTruthy()
  })

  it('Test is of the saved URL', async () => {
    const { calls } = await open({ trusted: true })
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(screen.getByText('Enter a public URL first.')).toBeTruthy()
    type('Public URL', 'https://example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(screen.getByText(/^Save it first/)).toBeTruthy()
    expect(calls.some((c) => c.method === 'network.test')).toBe(false)
  })

  it('the listen address is picked from this computer’s addresses, or typed', async () => {
    await open()
    const field = screen.getByRole('combobox', { name: 'Listen address' })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(field.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['127.0.0.1localhost only', '0.0.0.0all interfaces', '10.0.0.24ens18'])
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(value('Listen address')).toBe('10.0.0.24')
    expect(field.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('Empty: links start with http://10.0.0.24:7433')).toBeTruthy()
    type('Listen address', '100.64.0.7')
    expect(screen.getByText(/^Not up on this computer now/)).toBeTruthy()
  })

  it('Reset goes back to localhost only', async () => {
    const { calls } = await open({ info: { ...info, settings: { ...info.settings, listen: '0.0.0.0' } }, answers: { 'network.reset': info } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reset to localhost only' })))
    expect(calls).toContainEqual({ method: 'network.reset', params: {} })
    expect(value('Listen address')).toBe('127.0.0.1')
  })
})
