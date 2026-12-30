// The button that says yes to what the person may not have asked for.

import { createContext, use, useEffect, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react'
import './armed.css'

/** How long an approving button waits before it can be pressed. */
export const ARM_MS = 1000

/** How often what the button is in came to the front again. */
export const Turn = createContext(0)

/**
 * The button that approves in a core dialog, or says yes to a plugin's question: disabled for about a second after it appears, or its
 * dialog comes to the front again, so a click or a key meant for something else (a page's, a double click) cannot approve; a held key
 * never presses it. `quiet`: beside the answer that is offered first.
 */
export function ArmedButton({ ms = ARM_MS, quiet, className, disabled, onKeyDown, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { ms?: number; quiet?: boolean }): ReactNode {
  const turn = use(Turn)
  const [armedAt, setArmedAt] = useState<number>()
  const armed = armedAt === turn
  useEffect(() => {
    const t = setTimeout(() => setArmedAt(turn), ms)
    return () => clearTimeout(t)
  }, [ms, turn])
  return (
    <button
      type="button"
      {...rest}
      className={`${quiet ? '' : 'al-primary'}${armed ? '' : ' arming'}${className ? ` ${className}` : ''}`}
      style={{ '--arm-ms': `${ms}ms` } as CSSProperties}
      disabled={!armed || disabled}
      aria-disabled={!armed || disabled}
      onKeyDown={(e) => {
        if (e.repeat) e.preventDefault()
        onKeyDown?.(e)
      }}
    />
  )
}
