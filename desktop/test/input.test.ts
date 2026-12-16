import { test } from 'node:test'
import assert from 'node:assert/strict'
import { forwardInput } from '../../sdk/src/xterm/input.ts'

function fakeTerm() {
  const handlers: Record<string, (d: string) => void> = {}
  const on = (name: string) => (h: (d: string) => void) => {
    handlers[name] = h
    return { dispose: () => delete handlers[name] }
  }
  return { term: { onData: on('data'), onBinary: on('binary') } as any, emit: (name: string, d: string) => handlers[name]?.(d) }
}

test('keys and SGR mouse reports from onData are sent', () => {
  const { term, emit } = fakeTerm()
  const sent: string[] = []
  forwardInput(term, (d) => sent.push(d))
  emit('data', 'a')
  emit('data', '\x1b[<0;5;3M')
  assert.deepEqual(sent, ['a', '\x1b[<0;5;3M'])
})

test('default-encoding mouse reports from onBinary are sent (a click in vim without SGR mouse)', () => {
  const { term, emit } = fakeTerm()
  const sent: string[] = []
  forwardInput(term, (d) => sent.push(d))
  emit('binary', '\x1b[M %#')
  assert.deepEqual(sent, ['\x1b[M %#'])
})

test('focus reports are dropped', () => {
  const { term, emit } = fakeTerm()
  const sent: string[] = []
  forwardInput(term, (d) => sent.push(d))
  emit('data', '\x1b[I')
  emit('data', '\x1b[O')
  assert.deepEqual(sent, [])
})

test('a default-encoding report past column or row 95 is dropped, not sent as UTF-8', () => {
  const { term, emit } = fakeTerm()
  const sent: string[] = []
  forwardInput(term, (d) => sent.push(d))
  emit('binary', '\x1b[M ' + String.fromCharCode(32 + 100) + '#') // column 100: byte 132
  emit('binary', '\x1b[M #' + String.fromCharCode(32 + 96)) // row 96: byte 128
  emit('binary', '\x1b[M ' + String.fromCharCode(32 + 95) + '#') // column 95: byte 127, still one byte
  assert.deepEqual(sent, ['\x1b[M \x7f#'])
})
