import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { PermList } from './Permissions.tsx'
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
