// Toasts: short confirmations and failures at the bottom centre, announced politely.

import { useSyncExternalStore, type ReactNode } from 'react'
import { Icon } from './kit.tsx'

/** What the person can still do about it. */
interface ToastAct {
  label: string
  run: () => void
}

type Toast = { id: number; text: string; error: boolean; act?: ToastAct } | { id: number; pinned: ReactNode }

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export function toast(text: string, opts: { error?: boolean; ms?: number; act?: ToastAct } = {}): void {
  const id = next++
  toasts = [...toasts, { id, text, error: opts.error ?? false, ...(opts.act ? { act: opts.act } : {}) }]
  emit()
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id)
    emit()
  }, opts.ms ?? (opts.error || opts.act ? 8000 : 4200))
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
            {t.act ? (
              <button
                type="button"
                className="al-ghost al-small"
                onClick={() => {
                  toasts = toasts.filter((x) => x !== t)
                  emit()
                  t.act!.run()
                }}
              >
                {t.act.label}
              </button>
            ) : null}
          </div>
        ),
      )}
    </output>
  )
}
