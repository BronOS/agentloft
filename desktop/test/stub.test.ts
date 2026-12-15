import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EchoStub } from '../src/stub.ts'
import type { Frame, Size } from '../src/transport.ts'

const dec = new TextDecoder()
const tick = () => new Promise((r) => setTimeout(r, 5))

async function stub() {
  const s = new EchoStub()
  const out: string[] = []
  const sizes: Size[] = []
  s.onFrame((f: Frame) => out.push(dec.decode(f.bytes)))
  s.onSize((z) => sizes.push(z))
  await s.start({ cols: 80, rows: 24 })
  after(() => s.close())
  return { s, out, sizes }
}

test('echoes like cat in cooked mode', async () => {
  const { s, out } = await stub()
  s.input('ab')
  s.input('\x7f')
  s.input('\r')
  s.input('\x03')
  await tick()
  assert.deepEqual(out, ['ab', '\b \b', '\r\na\r\n', '^C\r\n'])
})

test('a viewport report never takes the size; input and Fit do', async () => {
  const { s, sizes } = await stub()
  s.viewport(100, 30)
  assert.deepEqual(sizes, [])
  s.input('x')
  assert.deepEqual(sizes, [{ cols: 100, rows: 30, owner: 1 }])
  s.viewport(90, 20)
  assert.deepEqual(sizes.at(-1), { cols: 90, rows: 20, owner: 1 })
})

test('taking the size at the same size still announces the owner', async () => {
  const { s, sizes } = await stub()
  await s.fit()
  assert.deepEqual(sizes, [{ cols: 80, rows: 24, owner: 1 }])
})
