import { describe, expect, it } from 'vitest'
import { commandLine, splitArgv } from './argv.ts'

const argv = (line: string) => {
  const r = splitArgv(line)
  if (!r.ok) throw new Error(r.error)
  return r.argv
}

describe('Command… is split into argv, never run through a shell', () => {
  it('splits on spaces and tabs', () => {
    expect(argv('  pnpm   run\tdev ')).toEqual(['pnpm', 'run', 'dev'])
  })
  it('keeps quoted spaces, and empty quoted words', () => {
    expect(argv(`git commit -m "fix the thing" ''`)).toEqual(['git', 'commit', '-m', 'fix the thing', ''])
    expect(argv(`echo 'a  b'"c d"e`)).toEqual(['echo', 'a  bc de'])
  })
  it('backslash keeps the next character, outside quotes and for " \\ $ ` inside double quotes', () => {
    expect(argv('ls my\\ folder')).toEqual(['ls', 'my folder'])
    expect(argv('echo "say \\"hi\\" \\\\ \\$x \\n"')).toEqual(['echo', 'say "hi" \\ $x \\n'])
    expect(argv("echo 'single \\ stays'")).toEqual(['echo', 'single \\ stays'])
  })
  it('expands nothing: $HOME, *, ~ and ; stay as typed', () => {
    expect(argv('echo $HOME *.ts ~/x a;b ; rm -rf /tmp/x')).toEqual(['echo', '$HOME', '*.ts', '~/x', 'a;b', ';', 'rm', '-rf', '/tmp/x'])
    expect(argv('echo $(whoami) `id` | cat > out && x')).toEqual(['echo', '$(whoami)', '`id`', '|', 'cat', '>', 'out', '&&', 'x'])
  })
  it('refuses an open quote, a trailing backslash and an empty line', () => {
    expect(splitArgv('echo "open')).toEqual({ ok: false, error: 'A double quote is not closed.' })
    expect(splitArgv("echo 'open")).toEqual({ ok: false, error: 'A single quote is not closed.' })
    expect(splitArgv('echo \\')).toEqual({ ok: false, error: 'The line ends with a backslash.' })
    expect(splitArgv('   ')).toEqual({ ok: false, error: 'Type a command.' })
  })
})

describe('commandLine', () => {
  it('quotes words as a shell needs them, and reads back the same', () => {
    expect(commandLine(['sh', '-c', 'echo hi; sleep 600'])).toBe("sh -c 'echo hi; sleep 600'")
    expect(commandLine(['git', 'log', '-p'])).toBe('git log -p')
    expect(commandLine(['echo', "it's", ''])).toBe("echo 'it'\\''s' ''")
    const words = ['sh', '-c', "printf '%s' \"$HOME\"", 'a b']
    expect(splitArgv(commandLine(words))).toEqual({ ok: true, argv: words })
  })
})
