// Compile-time checks only (run by `npm run typecheck`, never executed): the client is typed by method name.
import type { Client } from '../src/client.ts'

export async function typed(client: Client): Promise<void> {
  const ping = await client.call('system.ping', {})
  const version: number = ping.protocol
  void version

  const renamed = await client.call('project.update', { project: 'p1', name: 'New name' })
  const name: string = renamed.name
  void name
  // Every change is optional: a colour alone, or opening alone.
  await client.call('project.update', { project: 'p1', color: 'teal' })
  await client.call('project.update', { project: 'p1', open: false })

  const snapshot = await client.sync()
  const seq: number = snapshot.seq
  const folder: string | null = snapshot.projects[0]!.folder
  void seq, folder

  await client.call('terminal.open', { project: 'p1', launch: { kind: 'shell' }, cols: 80, rows: 24 })
  await client.call('terminal.open', { project: 'p1', launch: { kind: 'command', argv: ['make'] }, cols: 80, rows: 24 })
  await client.call('settings.set', { key: 'switchToOpened', value: false })

  // A send names its terminal; its outcome comes as `agents.outcome`.
  const sent = await client.call('agents.send', { terminal: 1, text: 'review this' })
  const sendId: string = sent.send
  void sendId
  const restarted = await client.call('terminal.restart', { terminal: 1, fresh: true })
  void restarted

  // @ts-expect-error: a send needs its text
  await client.call('agents.send', { terminal: 1 })
  // @ts-expect-error: no such method in the protocol
  await client.call('project.delete', {})
  // @ts-expect-error: renaming is project.update now
  await client.call('project.rename', { project: 'p1', name: 'x' })
  // @ts-expect-error: `name` must be a string
  await client.call('project.update', { project: 'p1', name: 3 })
  // @ts-expect-error: `project` is required
  await client.call('project.update', { name: 'x' })
  // @ts-expect-error: not a project colour
  await client.call('project.update', { project: 'p1', color: 'pink' })
  // @ts-expect-error: a setting's value has its key's type
  await client.call('settings.set', { key: 'switchToOpened', value: 'yes' })
  // @ts-expect-error: a command needs its argv
  await client.call('terminal.open', { project: 'p1', launch: { kind: 'command' }, cols: 80, rows: 24 })
}
