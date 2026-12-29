// The headers and the bytes of a message's parts. What a mail says of itself is not believed: its charset may not exist, its bytes
// may be broken.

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
