// The listen address: a text field with the addresses the daemon's computer has now. Pick one, or type one that is not
// up yet. The combobox pattern without completion: the list shows every address, whatever is typed; ↓/↑ open it and
// move in it, Enter takes the active one, Esc closes it.

import type { NetworkAddress } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { Icon } from '../ui/kit.tsx'

export function AddressField({
  value,
  onChange,
  addresses,
  ...input
}: { value: string; onChange: (v: string) => void; addresses: readonly NetworkAddress[] } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'role'>): ReactNode {
  const listId = useId()
  const field = useRef<HTMLInputElement>(null)
  /** The active row; null while the list is closed. */
  const [at, setAt] = useState<number | null>(null)
  const rows = [{ ip: '127.0.0.1', name: 'localhost only' }, { ip: '0.0.0.0', name: 'all interfaces' }, ...addresses]
  const open = at !== null
  const show = () => setAt(rows.findIndex((r) => r.ip === value))
  const take = (n: number) => {
    onChange(rows[n]!.ip)
    setAt(null)
  }
  return (
    <div className="combo">
      <input
        ref={field}
        type="text"
        role="combobox"
        aria-autocomplete="none"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && at >= 0 ? `${listId}-${at}` : undefined}
        value={value}
        {...input}
        onChange={(e) => {
          setAt(null)
          onChange(e.target.value)
        }}
        onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (at === null) return show()
            const step = e.key === 'ArrowDown' ? 1 : -1
            setAt(at < 0 ? (step > 0 ? 0 : rows.length - 1) : (at + step + rows.length) % rows.length)
          } else if (e.key === 'Enter' && at !== null && at >= 0) {
            e.preventDefault()
            take(at)
          } else if (e.key === 'Escape' && open) {
            // The list closes; Settings stays for a second Esc.
            e.preventDefault()
            e.stopPropagation()
            e.nativeEvent.stopImmediatePropagation()
            setAt(null)
          }
        }}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Show addresses"
        // The field keeps the focus: a press here must not blur it before the click.
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          field.current?.focus()
          if (open) setAt(null)
          else show()
        }}
      >
        <Icon name="chev" />
      </button>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role -- the combobox's popup: a <select> cannot be one */}
      <ul id={listId} role="listbox" aria-label="Addresses of the daemon’s computer" hidden={!open}>
        {rows.map((r, i) => (
          // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the keys are the input's (aria-activedescendant)
          <li
            key={`${r.ip} ${r.name}`}
            id={`${listId}-${i}`}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role -- an <option> lives only in a <select>; the keys are the input's
            role="option"
            aria-selected={i === at}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => take(i)}
          >
            <span className="mono">{r.ip}</span>
            <small>{r.name}</small>
          </li>
        ))}
      </ul>
    </div>
  )
}
