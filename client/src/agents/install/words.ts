// The words of installing an agent, as docs/ux/screens/agents-install.html has them: the computer's name, why an install
// did not end well, and the steps of each agent's own sign-in.

import type { AgentInfo, InstallTrouble } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { atStart, computerName, onThisComputer, useNetwork } from '../../settings/network.ts'

export interface Computer {
  /** "studio", or "this computer". */
  the: string
  /** The same where a sentence starts. */
  The: string
  /** The person sits at another one: a sign-in's link opens there, not here. */
  far: boolean
}

/** How long the name may take: without it the words go on with "its computer". */
const PATIENCE = 1500

/** The daemon's computer, or null until its name is known. */
export function useComputer(): Computer | null {
  const [network] = useNetwork()
  const [late, setLate] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setLate(true), PATIENCE)
    return () => clearTimeout(t)
  }, [])
  const the = computerName(network)
  if (!network && !late && the !== 'this computer') return null
  return { the, The: atStart(the), far: !onThisComputer() }
}

/** Why `a` is not there. `where`: the installer's own words are "below" in its tab, "in its tab" elsewhere. */
export function reason(a: AgentInfo, c: Computer, where: 'below' | 'in its tab' = 'below'): string {
  const from = a.installing?.from ?? 'its maker’s site'
  const again = 'then try again.'
  switch (a.installing?.trouble as InstallTrouble | undefined) {
    case 'unreachable':
      return `${c.The} could not reach ${from}. Check that ${c.the} has internet access, ${again}`
    case 'declined':
      return `${from} answered, but did not give ${c.the} the installer. It may not offer ${a.label} where ${c.the} is, or it may be busy. Try again later.`
    case 'noCurl':
      return a.installing?.help
        ? `${c.The} has no curl, the program that downloads the installer. Install curl with the command below. It asks for the administrator password of ${c.the}. Then try again.`
        : `${c.The} has no curl, the program that downloads the installer. Install curl, ${again}`
    case 'diskFull':
      return `The disk with your home folder is full. Make some room on ${c.the}, ${again}`
    case 'noMemory':
      return `${c.The} ran out of memory, and the system stopped the installer. It needs about 512 MB of free memory. Stop something on ${c.the}, or give it more memory, ${again}`
    case 'broken':
      return `Its program is there now, but it does not run on ${c.the}. The installer’s own words are ${where}.`
    case 'notFound':
      return 'The installer ended, but agentloft does not find the program. Its tab says what to do.'
    default:
      return `The installer stopped before it was done. Its own words ${where} say why.`
  }
}

/** The steps of `agent`'s own sign-in, for a person at this computer or away from it. */
export function signInSteps(agent: string, far: boolean, phone: boolean, bold: (words: string) => ReactNode): ReactNode[][] {
  const mine = bold(phone ? 'in the browser of this phone' : 'in the browser of your own computer')
  const end = 'agentloft keeps no password and no key.'
  const back = `Your browser opens. Sign in there, then come back to this tab. ${end}`
  if (agent === 'codex')
    return far
      ? [
          ['In ChatGPT’s ', bold('security settings'), ', allow device code login. You do this once; in a company’s workspace, its administrator does.'],
          ['Below, choose ', bold('Sign in with Device Code'), '.'],
          ['It shows a link and a code. Open the link ', mine, ` and type the code there. ${end}`],
        ]
      : [['Below, choose ', bold('Sign in with ChatGPT'), '.'], [back]]
  return far
    ? [
        ['Choose your kind of account.'],
        ['It shows a link. Open it ', mine, ' and sign in there.'],
        [`That page may show a code. Copy it and paste it below. ${end}`],
      ]
    : [['Choose your kind of account.'], [back]]
}
