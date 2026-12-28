// Quitting. Closing windows never stops anything. Only an explicit Quit reads "When the app quits": keep, and the
// app exits; stop, and a system dialog lists what will stop (Cancel by default) before `daemon.stop`.

import type { TabInfo, WhenAppQuits } from '@agentloft/sdk/protocol.gen.ts'
import { clean } from './confirm.ts'

/** The running programs a stop would end, as "project: title" lines, at most `max`, then how many more. Titles and
 * names are cleaned for the system dialog: a program sets its own title, and a line break or a bidi mark in it would
 * forge lines. */
export function whatStops(tabs: readonly TabInfo[], projectName: (id: string) => string, max = 12): string[] {
  const running = tabs.filter((t) => t.state.kind === 'running')
  const lines = running.slice(0, max).map((t) => `${clean(projectName(t.project))}: ${clean(t.title, 'a program')}`)
  if (running.length > max) lines.push(`and ${running.length - max} more`)
  return lines
}

export function stopWords(lines: string[]): { message: string; detail: string; yes: string; no: string } {
  const detail =
    lines.length === 0
      ? 'Nothing is running. agentloft stops, and nothing resumes until you start it again.'
      : `These stop now:\n${lines.join('\n')}\n\nShells close. Nothing resumes until you start agentloft again.`
  return { message: 'Quit and stop agentloft and all sessions?', detail, yes: 'Stop and quit', no: 'Cancel' }
}

/** Waits for `work` at most `ms`; its failure counts as done. */
export async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work.then(() => {}, () => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))])
  clearTimeout(timer)
}

export interface QuitDeps {
  setting(): WhenAppQuits
  lines(): string[]
  /** The system dialog; true only when the person chose to stop. */
  ask(words: ReturnType<typeof stopWords>): Promise<boolean>
  /** Every page saves what is typed in it (bounded): before the daemon goes. False: one has the only copy of a text, and
   * the person goes back to it. */
  save(): Promise<boolean>
  /** `daemon.stop`, then wait for the daemon to go (bounded). */
  stop(): Promise<void>
  exit(): void
}

/** An explicit Quit: true when the app exits, false when the person cancelled. */
export async function quit(d: QuitDeps): Promise<boolean> {
  if (d.setting() === 'stop') {
    if (!(await d.ask(stopWords(d.lines())))) return false
    if (!(await d.save())) return false
    await d.stop()
  } else if (!(await d.save())) return false
  d.exit()
  return true
}
