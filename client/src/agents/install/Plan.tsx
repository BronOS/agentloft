// What the person reads before anything runs: the maker's own command, exactly, where the program goes, and whose it is.

import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { copyText } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import type { Computer } from './words.ts'
import './install.css'

/** A command to read and to copy. agentloft never runs it from here. */
export function CopyBox({ text, what }: { text: string; what: string }): ReactNode {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    if (!(await copyText(text))) return toast('Not copied: select the command and copy it.', { error: true })
    setCopied(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="ai-cmd">
      <code>{text}</code>
      <button type="button" className="al-small al-ghost" aria-label={`Copy ${what}`} onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy'}
      </button>
      <output className="al-sr">{copied ? 'Copied' : ''}</output>
    </div>
  )
}

export function Plan({ agent, computer }: { agent: AgentInfo; computer: Computer }): ReactNode {
  if (!agent.installer) return null
  return (
    <div className="ai-plan">
      <p>This command runs on {computer.the}:</p>
      <CopyBox text={agent.installer.command} what={`the command for ${agent.label}`} />
      <p>
        It puts the program into your home folder: <code>{agent.installer.to}</code>
      </p>
    </div>
  )
}

/** Whose program it is; under it what Install approves. */
export function Maker({ agents, children }: { agents: readonly AgentInfo[]; children?: ReactNode }): ReactNode {
  return (
    <div className="ai-maker">
      <p>
        {agents.length > 1
          ? 'These are the makers’ own installers and programs, not agentloft’s. They run one after the other, each in its own tab, so you see all they do.'
          : 'This is the maker’s own installer and program, not agentloft’s. It runs in a tab, so you see all it does.'}{' '}
        No administrator password is needed.
      </p>
      {children}
    </div>
  )
}
