// The backend asks nothing of the host: it has no right to anything, and only its openers. Deno runs it, from the
// plugin's folder, with the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json --allow-read=.,../../sdk deno-test/

import plugin from '../backend/main.ts'

Deno.test('it asks nothing of the host', async () => {
  const asked: string[] = []
  const ctx = new Proxy({}, { get: (_, part) => void asked.push(String(part)) })
  await (plugin.activate as (ctx: unknown) => unknown)(ctx)
  if (asked.length > 0) throw new Error(`it asked for ${asked.join(', ')}`)
})
