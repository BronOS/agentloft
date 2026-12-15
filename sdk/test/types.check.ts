// Compile-time checks only (run by `npm run typecheck`, never executed): the client is typed by method name.
import type { Client } from '../src/client.ts'

export async function typed(client: Client): Promise<void> {
  const ping = await client.call('system.ping', {})
  const version: number = ping.protocol
  void version

  const renamed = await client.call('project.rename', { project: 'p1', name: 'New name' })
  const name: string = renamed.name
  void name

  // @ts-expect-error: no such method in the protocol
  await client.call('project.delete', {})
  // @ts-expect-error: `name` must be a string
  await client.call('project.rename', { project: 'p1', name: 3 })
  // @ts-expect-error: `project` is required
  await client.call('project.rename', { name: 'x' })
}
