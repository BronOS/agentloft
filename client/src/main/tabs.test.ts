import { describe, expect, it } from 'vitest'
import { programName } from './tabs.ts'

describe('programName', () => {
  it('is the last part of the program path, without the arguments', () => {
    expect(programName(['/usr/bin/git', 'log', '-p'])).toBe('git')
    expect(programName(['git', 'log'])).toBe('git')
    expect(programName(['./scripts/run.sh', '--token', 'x'])).toBe('run.sh')
    expect(programName(['/opt/tool/'])).toBe('tool')
  })
  it('falls back to "command" when there is no program', () => {
    expect(programName([])).toBe('command')
    expect(programName(['/'])).toBe('command')
  })
})
