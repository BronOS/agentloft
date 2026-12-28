// What opens a file, in words, and a command as a person types it.

import type { FileOpener, NamedOpener } from '@agentloft/sdk/protocol.gen.ts'
import { commandLine, splitArgv, type Split } from '../main/argv.ts'

/** Two openers are the same when their keys are. */
export const openerKey = (o: FileOpener): string => JSON.stringify(o.kind === 'plugin' ? [o.kind, o.plugin, o.opener] : o.kind === 'command' ? [o.kind, ...o.argv] : [o.kind])

/** An opener's name, and a command as it was typed: the person may have two for one program. */
export const openerName = (o: NamedOpener): string => (o.opener.kind === 'command' ? typedCommand(o.opener.argv) : o.title)

/** `{file}` stays as the person wrote it, without quotes. */
export const typedCommand = (argv: readonly string[]): string => argv.map((w) => (w === '{file}' ? w : commandLine([w]))).join(' ')

/** The files a choice is for. One that begins with a dot is an ending too: `.env` is also for prod.env. */
export const kindWords = (kind: string): string => (kind === '*' ? 'every other file' : kind.startsWith('.') ? `${kind} files` : `files named ${kind}`)

/** A command for a file, from the line the person typed. The daemon checks it again. */
export function fileCommand(line: string): Split {
  const split = splitArgv(line)
  if (!split.ok) return split
  const { argv } = split
  if (argv[0]!.includes('{file}')) return { ok: false, error: 'Begin with the program: nvim {file}' }
  if (argv[0]!.includes('/') && !argv[0]!.startsWith('/')) return { ok: false, error: 'Write the program’s name alone, or its whole path from /' }
  if (!argv.includes('{file}') || argv.some((w) => w !== '{file}' && w.includes('{file}'))) return { ok: false, error: 'Write {file} where the path goes, as a word of its own: nvim {file}' }
  return split
}
