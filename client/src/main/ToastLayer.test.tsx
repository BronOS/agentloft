import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ToastLayer } from './ToastLayer.tsx'

afterEach(cleanup)
const stack = () => document.querySelector('.toast-stack')!

describe('the window’s toasts', () => {
  it('sit in the window while no overlay is open, and inside the open overlay while one is', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    document.body.append(ovl)
    try {
      render(<ToastLayer>
        <p>Delivered to webhooks</p>
      </ToastLayer>)
      expect(ovl.contains(stack())).toBe(false)
      // A modal overlay leaves everything outside it behind it and inert: the toasts move into it while it is open.
      await act(async () => void ovl.setAttribute('open', ''))
      expect(ovl.contains(stack())).toBe(true)
      expect(stack().textContent).toBe('Delivered to webhooks')
      await act(async () => void ovl.removeAttribute('open'))
      expect(ovl.contains(stack())).toBe(false)
    } finally {
      ovl.remove()
    }
  })
})
