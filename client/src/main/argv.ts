// The command that opens a file: a line typed by a person, split into argv by the shell's quoting rules and nothing else. The program
// is run directly, never through a shell, so nothing is expanded: `$HOME`, `*`, `~` and `;` are plain characters.
//
// Outside quotes a backslash keeps the next character as it is. Single quotes keep everything up to the next single
// quote. Double quotes keep everything except a backslash before `"`, `\`, `$` or a backtick, which keeps that
// character. Words are separated by spaces and tabs; '' and "" make an empty word.

export type Split = { ok: true; argv: string[] } | { ok: false; error: string }

export function splitArgv(line: string): Split {
  const argv: string[] = []
  let word = ''
  let inWord = false
  let i = 0
  while (i < line.length) {
    const c = line[i]!
    if (c === ' ' || c === '\t' || c === '\n') {
      if (inWord) argv.push(word)
      word = ''
      inWord = false
      i++
      continue
    }
    inWord = true
    if (c === '\\') {
      if (i + 1 >= line.length) return { ok: false, error: 'The line ends with a backslash.' }
      word += line[i + 1]
      i += 2
      continue
    }
    if (c === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return { ok: false, error: 'A single quote is not closed.' }
      word += line.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (c === '"') {
      i++
      let closed = false
      while (i < line.length) {
        const d = line[i]!
        if (d === '"') {
          closed = true
          i++
          break
        }
        if (d === '\\' && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) {
          word += line[i + 1]
          i += 2
          continue
        }
        word += d
        i++
      }
      if (!closed) return { ok: false, error: 'A double quote is not closed.' }
      continue
    }
    word += c
    i++
  }
  if (inWord) argv.push(word)
  if (argv.length === 0) return { ok: false, error: 'Type a command.' }
  return { ok: true, argv }
}

/** Quotes a word back into the line it came from, so it reads as a shell (and `splitArgv`) would need it. */
export function quoteWord(w: string): string {
  return w !== '' && /^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`
}

/** The line the person's login shell runs in this command, when it is one (`shell_line.rs`). */
export function shellLine(argv: readonly string[]): string | null {
  const [i, c, line] = argv.slice(-3)
  return (argv.length === 4 || argv.length === 5) && i === '-i' && c === '-c' ? line! : null
}

/** What a line is called: its first word when that is plainly a program, so a guest never sees more (`shell_line.rs`). */
export function lineName(line: string): string {
  const first = line.trim().split(/\s+/)[0]!
  return (/^[\p{L}\p{N}._+\-/~@]+$/u.test(first) && first.split('/').at(-1)) || 'command'
}

/** What a tab runs, as the person wrote it. */
export const ranLine = (argv: readonly string[]): string => shellLine(argv) ?? commandLine(argv)

/** A line may be sent as it is: the person's shell reads it. */
export const lineOk = (line: string): boolean => line.trim() !== '' && line.length <= 4096

/** A command as a person would type it: `sh -c 'echo hi; sleep 600'`, not its words run together. */
export function commandLine(argv: readonly string[]): string {
  return argv.map(quoteWord).join(' ')
}

