import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { TurnOffDialog } from './TurnOffDialog.tsx'

afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const running = [
  { terminal: 1, title: 'webhooks', status: 'busy' as const, model: 'Opus 5.5' },
  { terminal: 2, title: 'api docs', status: 'waiting' as const, model: null },
]

describe('turning an agent off in a project', () => {
  it('names the agents it leaves running, and what happens to them', () => {
    render(<TurnOffDialog agent="Codex" project="harbor-api" running={running} queued={[]} onCancel={() => {}} onConfirm={() => {}} />)
    expect(screen.getByRole('heading', { name: 'Turn Codex off in harbor-api?' })).toBeTruthy()
    const body = document.querySelector('.al-dialog-body')!.textContent!
    expect(body).toContain('2 Codex agents run here. They keep running, but agentloft no longer sees what they are doing and sends them nothing.')
    expect(body).toContain('webhooks')
    expect(body).toContain('Its entries stay in the + menu, saying “off here”. Other projects are not changed.')
  })

  it('says which waiting texts are dropped, and that their senders are told', () => {
    render(<TurnOffDialog agent="Codex" project="harbor-api" running={running} queued={[{ title: 'api docs', count: 1, from: ['Mail'] }]} onCancel={() => {}} onConfirm={() => {}} />)
    const body = document.querySelector('.al-dialog-body')!.textContent!
    expect(body).toContain('1 text waiting for “api docs” is dropped')
    expect(body).toContain('Mail is told it was not delivered.')
  })

  it('with nothing running, says so', () => {
    render(<TurnOffDialog agent="Codex" project="harbor-api" running={[]} queued={[]} onCancel={() => {}} onConfirm={() => {}} />)
    expect(document.querySelector('.al-dialog-body')!.textContent).toContain('No Codex agent runs here.')
  })

  it('Cancel is the safe default; Turn off confirms', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(<TurnOffDialog agent="Codex" project="harbor-api" running={running} queued={[]} onCancel={onCancel} onConfirm={onConfirm} />)
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('data-autofocus')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(onConfirm).toHaveBeenCalled()
  })
})
