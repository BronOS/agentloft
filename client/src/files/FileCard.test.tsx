// What the desktop app adds in a window on this computer's daemon: the system's own app and Finder, on the card of a file
// that is not text and in the tab's menu. A window without the two verbs (an older app, a browser) has neither.

import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import type { Ask, Win } from '../context.ts'

const app = vi.hoisted(() => ({ bridge: null as object | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  get bridge() {
    return app.bridge
  },
  get appWindow() {
    return app.bridge
  },
  remoteWindow: null,
}))
afterEach(cleanup)

const did: string[] = []
const BRIDGE = {
  platform: 'mac',
  openInSystem: async (project: string, path: string) => {
    did.push(`open ${project} ${path}`)
    throw new Error('run.command could run something instead of being shown')
  },
  reveal: async (project: string, path: string) => void did.push(`reveal ${project} ${path}`),
}

async function card(bridge: object | null, onDownload?: () => void) {
  did.length = 0
  vi.resetModules()
  app.bridge = bridge
  // The toasts are the card's own module's, loaded anew with it.
  const [{ FileCard }, toasts] = await Promise.all([import('./FileCard.tsx'), import('../ui/toast.tsx')])
  renderInApp(
    <>
      <FileCard project="p1" path="bin/run.command" size={10} cannot={null} onDownload={onDownload} />
      <toasts.Toasts />
    </>,
  )
}

it('the card opens the file in its system app, and says why when that is refused; Finder is beside', async () => {
  await card(BRIDGE)
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Open in its system app' })))
  expect(screen.getByText('run.command could run something instead of being shown')).toBeTruthy()
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' })))
  expect(did).toEqual(['open p1 bin/run.command', 'reveal p1 bin/run.command'])
})

it('elsewhere there is neither, and the file is downloaded instead', async () => {
  for (const bridge of [null, { platform: 'mac' }]) {
    await card(bridge, () => void did.push('download'))
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Download'])
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(did).toEqual(['download'])
    cleanup()
  }
  await card({ platform: 'mac' })
  expect(screen.queryByRole('button')).toBeNull()
})

it('a download is for every window but the app’s on this computer', async () => {
  for (const [bridge, has] of [
    [null, true],
    [BRIDGE, false],
    [{ platform: 'mac' }, false],
  ] as const) {
    vi.resetModules()
    app.bridge = bridge
    expect((await import('./system.ts')).download !== null).toBe(has)
  }
})

it('the tab’s menu has them for a file’s pane and for a command’s terminal, and asks by the pane shown now', async () => {
  const file: FileInfo = { id: 4, project: 'p1', path: 'docs/a.pdf', opener: { kind: 'card' }, preview: false, generation: 7 }
  const shell = tab(1, 'shell')
  const nvim = tab(2, 'a.sh', { kind: 'command', file: { path: 'a.sh' } })
  const items = async (bridge: object | null, what: 'file' | number) => {
    did.length = 0
    vi.resetModules()
    app.bridge = bridge
    const asked: Ask[] = []
    const [{ FileItems, OwnItems }, context] = await Promise.all([import('../main/TabMenu.tsx'), import('../context.ts')])
    const layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }
    const win = { layout, project: null, files: new Map([[4, file]]), tabs: new Map([[1, shell], [2, nvim]]), views: new Map(), pages: new Map(), rooms: new Map(), actions: {}, notice: () => {}, ask: (a: Ask) => asked.push(a) } as unknown as Win
    const { App } = context
    const r = renderInApp(<div />)
    r.rerender(
      <App.Provider value={{ session: { call: async () => ({}) }, model: r.model } as never}>
        <context.WinContext.Provider value={win}>{what === 'file' ? <FileItems file={4} /> : <OwnItems terminal={what} top={{ kind: 'pane', terminal: what } as never} />}</context.WinContext.Provider>
      </App.Provider>,
    )
    return asked
  }
  const asked = await items(BRIDGE, 'file')
  fireEvent.click(screen.getByText('Open with…'))
  await act(async () => void fireEvent.click(screen.getByText('Reveal in Finder')))
  expect(asked).toEqual([{ kind: 'openWith', file: { id: 4, generation: 7 } }])
  expect(did).toEqual(['reveal p1 docs/a.pdf'])
  expect(screen.queryByText('Download')).toBeNull()
  cleanup()
  const more = await items({ ...BRIDGE, platform: 'linux' }, 2)
  fireEvent.click(screen.getByText('Open with…'))
  await act(async () => void fireEvent.click(screen.getByText('Show in file manager')))
  expect(more).toEqual([{ kind: 'openWith', file: { terminal: 2 } }])
  expect(did).toEqual(['reveal p1 a.sh'])
  cleanup()
  await items(BRIDGE, 1)
  expect(screen.queryByText('Open with…')).toBeNull()
  cleanup()
  await items(null, 'file')
  expect(screen.queryByText('Reveal in Finder')).toBeNull()
  expect(screen.getByText('Open with…')).toBeTruthy()
  expect(screen.getByText('Download')).toBeTruthy()
})
