import { describe, expect, it } from 'vitest'
import { applyCloseButton } from './look.ts'

describe('the close button’s side', () => {
  it('the page says which side the ✕ sits on: left or right', () => {
    const root = document.createElement('html')
    applyCloseButton(root, 'right')
    expect(root.dataset.close).toBe('right')
    applyCloseButton(root, 'left')
    expect(root.dataset.close).toBe('left')
  })
})
