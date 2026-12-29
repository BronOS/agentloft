// The pictures of a mail, as bytes the page may show: the mail's own at once, those on the web only when the person asks for that
// one message, for a request tells its sender that the mail was read, when and from where.
//
// A picture on the web comes through agentloft's daemon (`fetchPublic`): public addresses alone, also after a redirect, with no
// cookies and nothing about the person's browser. What comes, from there or from the mail, is a picture by its own bytes, never by
// what it is called: PNG, JPEG, GIF or WebP, and not one that is small to send and huge to draw. SVG is a document that can hold
// programs and addresses, so it is none.

import { lanes, UNITS } from './limit.js'
import { bytesOf } from './mime.js'

/** For one message, its own and those of the web apart. Four at once is what the daemon takes from a plugin. */
export const LIMIT = { count: 50, each: 5 * 1024 * 1024, all: 25 * 1024 * 1024, eachMs: 10_000, allMs: 45_000, atOnce: 4 }
const MAX_SIDE = 12_000
const MAX_POINTS = 40_000_000

/** `{ type, width, height }` of a picture this plugin shows, by its bytes; null for anything else. */
export function pictureOf(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const text = (at, n) => String.fromCharCode(...bytes.subarray(at, at + n))
  let found = null
  try {
    if (v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && text(12, 4) === 'IHDR') found = ['png', v.getUint32(16), v.getUint32(20)]
    else if (/^GIF8[79]a$/.test(text(0, 6))) found = ['gif', v.getUint16(6, true), v.getUint16(8, true)]
    else if (v.getUint16(0) === 0xffd8) found = ['jpeg', ...jpegSize(v)]
    else if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') found = ['webp', ...webpSize(v, text(12, 4))]
  } catch {
    // Cut off before its size.
  }
  if (!found) return null
  const [kind, width, height] = found
  if (!(width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_POINTS)) return null
  return { type: `image/${kind}`, width, height }
}

/** The size in the first frame header: https://www.w3.org/Graphics/JPEG/itu-t81.pdf, B.2.2 */
function jpegSize(v) {
  for (let at = 2; ; ) {
    while (v.getUint8(at) === 0xff && v.getUint8(at + 1) === 0xff) at++
    if (v.getUint8(at) !== 0xff) return []
    const kind = v.getUint8(at + 1)
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return [v.getUint16(at + 7), v.getUint16(at + 5)]
    if (kind === 0xda || kind === 0xd9) return []
    at += 2 + v.getUint16(at + 2)
  }
}

/** https://developers.google.com/speed/webp/docs/riff_container */
function webpSize(v, chunk) {
  if (chunk === 'VP8X') return [1 + (v.getUint32(24, true) & 0xffffff), 1 + ((v.getUint32(26, true) >>> 8) & 0xffffff)]
  if (chunk === 'VP8 ') return [v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff]
  if (chunk !== 'VP8L') return []
  const bits = v.getUint32(21, true)
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
}

/**
 * Loads pictures one message asks for, and tells of each as it comes.
 * @param {{ id: string, web?: string, data?: string, attachment?: { message: string, attachment: string }, size?: number }[]} wanted
 * @param {{
 *   fetchPublic: (url: string, o: object) => Promise<{ status: number, bytes: Uint8Array }>,
 *   ask: (args: object, o: object) => Promise<any>, put: (bytes: Uint8Array, type: string) => Promise<any>,
 *   got: (id: string, picture: { ref: any, width: number, height: number }) => void, signal: AbortSignal,
 *   limit?: typeof LIMIT,
 * }} o `ask`: an attachment of the mail's from Gmail
 * @returns {Promise<{ failed: string[], later: boolean, rest: number }>} the ids that did not come; `later`: trying again may help;
 *   `rest`: how many were not asked for, for these were enough at a time
 */
export async function loadPictures(wanted, { fetchPublic, ask, put, got, signal, limit = LIMIT }) {
  const lane = lanes(limit.atOnce)
  const end = AbortSignal.any([signal, AbortSignal.timeout(limit.allMs)])
  const failed = []
  let rest = Math.max(0, wanted.length - limit.count)
  let left = limit.all
  let later = false
  let stop = false

  const bytesFor = async (w) => {
    if (w.data !== undefined) return bytesOf(w.data)
    const how = { signal: AbortSignal.any([end, AbortSignal.timeout(limit.eachMs)]), timeoutMs: limit.eachMs }
    if (w.attachment) {
      if (w.size > limit.each) return null
      // In base64, and the JSON around it.
      const answer = await ask(w.attachment, { ...how, units: UNITS.attachment, maxBytes: Math.ceil(limit.each * 1.4) })
      return typeof answer?.data === 'string' ? bytesOf(answer.data) : null
    }
    const answer = await fetchPublic(w.web, { ...how, maxBytes: limit.each })
    return answer.status === 200 ? answer.bytes : null
  }

  const one = async (w) => {
    if (left <= 0 && !stop && !end.aborted) return void rest++
    if (stop || end.aborted) {
      later = true
      return void failed.push(w.id)
    }
    try {
      const bytes = await bytesFor(w)
      const picture = bytes && bytes.length <= limit.each ? pictureOf(bytes) : null
      if (!picture) return void failed.push(w.id)
      if ((left -= bytes.length) < 0) return void rest++
      const ref = await put(bytes, picture.type)
      if (!signal.aborted) got(w.id, { ref, width: picture.width, height: picture.height })
    } catch (e) {
      failed.push(w.id)
      // The daemon's limit for a minute, or Gmail's: the others would be refused too.
      if (e?.reason === 'rate' || e?.kind === 'busy') stop = true
      // What is refused for its address, its size or its type will be again.
      later ||= stop || end.aborted || e?.kind === 'network' || ['unavailable', 'timeout', 'limited'].includes(e?.code)
    }
  }
  await Promise.all(wanted.slice(0, limit.count).map((w) => lane(() => one(w))))
  return { failed, later, rest }
}
