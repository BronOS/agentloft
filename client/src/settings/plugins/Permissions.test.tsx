import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArmedButton, PermList } from './Permissions.tsx'
import { PERMS } from './fixtures.ts'

afterEach(cleanup)


describe('the permission words', () => {
  it('the_dialog_draws_the_daemons_words', () => {
    render(<PermList perms={PERMS} />)
    const items = screen.getAllByRole('listitem').map((li) => li.textContent)
    expect(items).toEqual([
      'Run gh as you, outside the sandboxA program it runs can do anything you can.',
      'Read and change files in the project',
      'Connect to api.github.comNew',
      'Its views can send what they show to any website',
    ])
    expect(document.querySelector('li[data-tone="run"] code')!.textContent).toBe('gh')
  })

  it('a word with markup is text', () => {
    render(<PermList perms={[{ key: 'x', tone: 'other', text: ['<img src=x onerror=alert(1)>', { code: '<b>c</b>' }] }]} />)
    expect(document.querySelector('img, b')).toBeNull()
  })
})

describe('an approving button', () => {
  it('the_approval_is_not_armed_at_once', () => {
    vi.useFakeTimers()
    try {
      const pressed: string[] = []
      render(<ArmedButton onClick={() => void pressed.push('click')}>Install</ArmedButton>)
      const b = screen.getByRole('button', { name: 'Install' }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      fireEvent.click(b)
      expect(pressed).toEqual([])
      act(() => void vi.advanceTimersByTime(999))
      expect(b.disabled).toBe(true)
      act(() => void vi.advanceTimersByTime(1))
      expect(b.disabled).toBe(false)
      // A held key never presses it.
      const held = fireEvent.keyDown(b, { key: 'Enter', repeat: true })
      expect(held).toBe(false)
      fireEvent.click(b)
      expect(pressed).toEqual(['click'])
    } finally {
      vi.useRealTimers()
    }
  })
})
