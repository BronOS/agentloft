// What is typed for files dropped on a terminal: each path a word of a shell, with a space after it. The daemon has the same
// for files that come from another computer (`daemon/src/transfers/drops.rs`), with the same tests.

/** Signs that are not seen: the daemon's `is_invisible`. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u{E0000}-\u{E0FFF}]|\u034F|\u17B4|\u17B5|\u180B|\u180C|\u180D|\u180F/u
const PLAIN = /^(?!-)[\p{L}\p{N}/._\-+,@%:]+$/u

const bytes = (sign: string) => [...new TextEncoder().encode(sign)].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('')

/** In single quotes a shell reads nothing but the quote itself. A sign that is not seen, a line end above all, is never typed
 * as it is: `$'…'`, which bash and zsh know, writes it out. */
export function quoted(path: string): string {
  if (!UNSEEN.test(path)) return PLAIN.test(path) ? path : `'${path.replaceAll("'", String.raw`'\''`)}'`
  return `$'${[...path].map((c) => (c === "'" || c === '\\' ? `\\${c}` : UNSEEN.test(c) ? bytes(c) : c)).join('')}'`
}

export const typed = (paths: readonly string[]): string => paths.map((p) => `${quoted(p)} `).join('')
