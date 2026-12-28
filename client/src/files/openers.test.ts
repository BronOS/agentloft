import { describe, expect, it } from 'vitest'
import { fileCommand, kindWords, openerKey, typedCommand } from './openers.ts'

describe('openers in words', () => {
  it('a command reads as it was typed, and splits into the same words again', () => {
    for (const argv of [['nvim', '{file}'], ['nvim', '-c', 'set ro', '{file}'], ['/opt/my tools/less', '--', '{file}', "it's"]]) {
      expect(fileCommand(typedCommand(argv))).toEqual({ ok: true, argv })
    }
    expect(typedCommand(['nvim', '{file}'])).toBe('nvim {file}')
  })

  it('two openers are the same by what they are, not by how they are written', () => {
    expect(openerKey({ opener: 'x', kind: 'plugin', plugin: 'a.b' })).toBe(openerKey({ kind: 'plugin', plugin: 'a.b', opener: 'x' }))
    const keys = [openerKey({ kind: 'system' }), openerKey({ kind: 'card' }), openerKey({ kind: 'command', argv: ['system'] }), openerKey({ kind: 'command', argv: ['a b'] }), openerKey({ kind: 'command', argv: ['a', 'b'] })]
    expect(new Set(keys).size).toBe(keys.length)
    // A command of two words is no plugin's opener.
    expect(openerKey({ kind: 'command', argv: ['a.b', 'x'] })).not.toBe(openerKey({ kind: 'plugin', plugin: 'a.b', opener: 'x' }))
  })

  it('a kind says which files it is', () => {
    expect([kindWords('.sh'), kindWords('Makefile'), kindWords('*')]).toEqual(['.sh files', 'files named Makefile', 'every other file'])
  })
})
