// The text of a message, from the parts Gmail gives with `format=full`: the plain text, or else the HTML one as text. What a mail
// says of itself is not believed: its tree may be endless, its charset may not exist, its bytes may be broken.
//
// The parts: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages#messagepart

import { textOf } from './text.js'

const MAX_PARTS = 500
const MAX_DEPTH = 30
/** Of one part, in base64: far more than anybody reads. */
const MAX_DATA = 2 * 1024 * 1024

export function partHeader(part, name) {
  const found = Array.isArray(part?.headers) ? part.headers.find((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name) : null
  return typeof found?.value === 'string' ? found.value.slice(0, 2_000) : ''
}

/** Bytes as text. An unknown charset is read as UTF-8, and what is no text in it becomes U+FFFD. */
export function decodeBytes(bytes, charset) {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** base64, or base64url as Gmail's; broken base64 is empty. */
export function bytesOf(data) {
  try {
    return Uint8Array.from(atob(data.replaceAll('-', '+').replaceAll('_', '/').replace(/[\s=]+/g, '')), (c) => c.charCodeAt(0))
  } catch {
    return new Uint8Array()
  }
}

const charsetOf = (type) => /charset\s{0,9}=\s{0,9}["']?([\w.:-]{1,40})/i.exec(type)?.[1]

/**
 * `=?UTF-8?B?…?=` in a header, decoded (https://www.rfc-editor.org/rfc/rfc2047). Gmail does it already, though its reference does
 * not say so; a word it left is read here, or stays as it is.
 */
export function decodeWords(value) {
  if (!value.includes('=?')) return value
  const word = /=\?([\w.:-]{1,40})(?:\*[\w-]{1,20})?\?([bq])\?([^\s?]{0,2000})\?=/gi
  return value.replace(/(\?=)\s+(?==\?)/g, '$1').replace(word, (_, charset, how, text) => {
    if (/b/i.test(how)) return decodeBytes(bytesOf(text), charset)
    const raw = text.replaceAll('_', ' ').replace(/=([0-9a-f]{2})/gi, (_, x) => String.fromCharCode(parseInt(x, 16)))
    return decodeBytes(Uint8Array.from(raw, (c) => c.charCodeAt(0)), charset)
  })
}

/** What a message says, as plain text; '' when it says nothing that can be read. */
export function messageText(message) {
  const found = { plain: '', html: '' }
  let left = MAX_PARTS
  const visit = (part, depth) => {
    if (typeof part !== 'object' || part === null || depth > MAX_DEPTH || left-- <= 0) return
    // An attached mail or page is not what this one says.
    if (part.filename || /^\s*attachment/i.test(partHeader(part, 'content-disposition'))) return
    const type = String(part.mimeType ?? '').toLowerCase()
    if (Array.isArray(part.parts) && part.parts.length) {
      for (const p of part.parts) {
        if (left <= 0) return
        visit(p, depth + 1)
      }
      return
    }
    const kind = type === 'text/plain' ? 'plain' : type === 'text/html' ? 'html' : null
    const data = part.body?.data
    if (!kind || found[kind] || typeof data !== 'string') return
    // Whole groups of four, so that a cut is no broken base64.
    const text = decodeBytes(bytesOf(data.slice(0, MAX_DATA)), charsetOf(partHeader(part, 'content-type')))
    if (text.trim()) found[kind] = text
  }
  visit(message?.payload, 0)
  return found.plain ? tidy(found.plain) : textOf(found.html)
}

/** Line ends as one, no other control characters, and no more than one empty line at a time. */
export function tidy(text) {
  return text
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\t\n])\p{Cc}/gu, '')
    // Not by a pattern: one for the blanks before a line end looks at a long run of them once for each.
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
