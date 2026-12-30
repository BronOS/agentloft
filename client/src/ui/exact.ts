// A path or an address in a question of agentloft's: the person's yes is to it, so two that differ never look the same.

/** What is not seen in a path, or hides in it: a sign without a look of its own, white space that is no single space between two
 * others, marks past the fourth on a letter, and the two signs that stand for such here. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800\u2423\\]|[^\S ]|^ | $| (?=[ /])|(?<=[ /]) |(?<=\p{M}{4})\p{M}/gu
const sign = (c: string) => (c === ' ' ? '␣' : `\\u{${c.codePointAt(0)!.toString(16)}}`)

/** `text` so that no other one looks the same: what is not seen in it is told, and a sign that is only another way to write one.
 * Signs that merely look alike (letters of two scripts, a hyphen and a dash, two slashes) are not told apart. */
export function exact(text: string): string {
  // The Kelvin sign is a K for whoever reads it.
  const told = text.replace(UNSEEN, sign).replace(/\P{ASCII}/gu, (c) => (c.normalize('NFC') === c ? c : sign(c)))
  // A letter and its mark in one sign, or in two (Korean ones are of parts): on some disks two names.
  return told.normalize('NFC') === told ? told : told.replace(/[\p{M}\u1160-\u11ff]/gu, sign)
}
