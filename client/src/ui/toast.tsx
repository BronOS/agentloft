// Toasts: short confirmations and failures at the bottom centre, announced politely.

import { useSyncExternalStore, type ReactNode } from 'react'
import { Icon } from './kit.tsx'

type Toast = { id: number; text: string; error: boolean } | { id: number; pinned: ReactNode }

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export function toast(text: string, opts: { error?: boolean; ms?: number } = {}): void {
  const id = next++
  toasts = [...toasts, { id, text, error: opts.error ?? false }]
  emit()
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id)
    emit()
  }, opts.ms ?? (opts.error ? 8000 : 4200))
}

/** Something under way among the toasts, until it is taken away again with what this answers. */
export function pin(pinned: ReactNode): () => void {
  const id = next++
  toasts = [...toasts, { id, pinned }]
  emit()
  return () => {
    toasts = toasts.filter((t) => t.id !== id)
    emit()
  }
}

export function Toasts() {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => toasts,
  )
  return (
    <output className="toasts" aria-live="polite">
      {list.map((t) =>
        'pinned' in t ? (
          <div key={t.id} className="al-toast pinned">
            {t.pinned}
          </div>
        ) : (
          <div key={t.id} className="al-toast" data-tone={t.error ? 'error' : undefined}>
            <Icon name={t.error ? 'warn' : 'check'} />
            <span>{t.text}</span>
          </div>
        ),
      )}
    </output>
  )
}
