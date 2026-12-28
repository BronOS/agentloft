import { describe, expect, it } from 'vitest'
import { ending, fileName, parts, sizeWords } from './names.ts'

describe('a file in words', () => {
  it('its folder and its name', () => {
    expect(parts('src/lib/time.ts')).toEqual({ dir: 'src/lib/', name: 'time.ts' })
    expect(parts('README.md')).toEqual({ dir: '', name: 'README.md' })
  })
  it('a guest’s, that has no path', () => {
    expect(fileName({ id: 1, project: 'p1', path: '', opener: { kind: 'card' }, preview: false, generation: 0 })).toBe('File')
    expect(fileName(undefined)).toBe('File')
  })
  it('its ending: a hidden file has none', () => {
    expect(ending('harbor.tar.gz')).toBe('.gz')
    expect(ending('.gitignore')).toBeNull()
    expect(ending('Makefile')).toBeNull()
    expect(ending('odd.')).toBeNull()
  })
  it('its size', () => {
    const MB = 1024 * 1024
    expect([0, 1, 1023, 1024, 38 * 1024, 6.2 * MB, 16 * MB, MB - 1].map((n) => sizeWords(Math.round(n)))).toEqual(['0 bytes', '1 byte', '1023 bytes', '1 KB', '38 KB', '6.2 MB', '16 MB', '1 MB'])
  })
})
