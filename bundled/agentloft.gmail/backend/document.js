// A thread as the page shows it and as an agent gets it, from Gmail's `format=full`. Both come from one tree per message
// (sanitize.js), so they say the same.
//
// The parts of a message: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages#messagepart. Of
// `multipart/alternative` the richest is taken, as in every mail program; other parts are read one after another, for some
// programs write the text after a picture as a part of its own.

import { addressOf, clean, isId, keptOf } from './model.js'
import { bytesOf, decodeBytes, partHeader } from './mime.js'
import { wordsOf } from './html.js'
import { Blank, cidKey, isForwarded, plainTree, sanitize } from './sanitize.js'
import { textOf } from './saying.js'
import { STEPS, THREAD_STEPS, TooMuchWork, Work } from './work.js'

/** The newest messages of a thread; Gmail has the others. */
const MESSAGES = 100
/** What goes to the page in one message is 1 MiB at most: a body, and the names of what is attached to it. */
const MAX_BODY = 800_000
const MAX_FILES = 100
/** Of those an agent hears by name. */
const MAX_NAMED = 20
/** All bodies of a thread together, as the page gets them. */
const MAX_ALL = 8_000_000
const MAX_PARTS = 500
const MAX_DEPTH = 30
const MAX_BODIES = 10
/** Of one body, in base64. */
const MAX_DATA = 4 * 1024 * 1024
/** agentloft gives an agent 40 KiB of an item (docs/plugins/guide.md), and what is over is cut at the end, where the newest is. */
const ITEM_BYTES = 38 * 1024

const bytes = (text) => new TextEncoder().encode(text).length
const charsetOf = (part) => /charset\s{0,9}=\s{0,9}["']?([\w.:-]{1,40})/i.exec(partHeader(part, 'content-type'))?.[1]
const nameOf = (part) => (typeof part.filename === 'string' ? clean(part.filename, 200) : '')
const sizeOf = (part) => (Number.isFinite(part.body?.size) && part.body.size >= 0 ? part.body.size : null)

/** What a message is made of: { bodies: [{ html, data?, attachment?, charset }], images, files }. */
export function partsOf(message) {
  const images = []
  const files = []
  let left = MAX_PARTS
  const visit = (part, depth) => {
    if (typeof part !== 'object' || part === null || depth > MAX_DEPTH || left-- <= 0) return []
    const type = String(part.mimeType ?? '').toLowerCase()
    const attached = Boolean(part.filename) || /^\s*attachment/i.test(partHeader(part, 'content-disposition'))
    const body = typeof part.body === 'object' && part.body !== null ? part.body : {}
    const source = { ...(typeof body.data === 'string' ? { data: body.data } : {}), ...(typeof body.attachmentId === 'string' ? { attachment: body.attachmentId } : {}) }
    // A mail in the mail is a file here: what it says is not what this one says.
    if (/^message\//.test(type)) return (files.push({ name: nameOf(part) || 'Attached mail', size: sizeOf(part) }), [])
    if (Array.isArray(part.parts) && part.parts.length) {
      const inner = part.parts.slice(0, MAX_PARTS).map((p) => visit(p, depth + 1))
      if (type !== 'multipart/alternative') return inner.flat()
      return inner.findLast((b) => b.some((x) => x.html)) ?? inner.find((b) => b.length) ?? []
    }
    if (/^image\//.test(type)) {
      images.push({ cid: cidKey(partHeader(part, 'content-id')), name: nameOf(part) || 'Picture', size: sizeOf(part), ...source })
      return []
    }
    if (!attached && (type === 'text/html' || type === 'text/plain')) return [{ html: type === 'text/html', charset: charsetOf(part), size: sizeOf(part), ...source }]
    if (attached || source.attachment) files.push({ name: nameOf(part) || 'Unnamed file', size: sizeOf(part) })
    return []
  }
  const bodies = visit(message?.payload, 0).slice(0, MAX_BODIES)
  return { bodies, images, files }
}

const read = (body) => (body.data ? decodeBytes(bytesOf(body.data.slice(0, MAX_DATA)), body.charset) : '')

/**
 * One message's body: { tree, paper, cut, plain, pictures, files, more }. `plain`: its look was too much to make, and these are its
 * words alone; `more`: how many attached files are not named.
 */
function bodyOf(message, work) {
  const { bodies, images, files } = partsOf(message)
  const forwarded = isForwarded(partHeader(message.payload, 'subject'))
  const own = new Map(images.flatMap((image, i) => (image.cid ? [[image.cid, i]] : [])))
  const texts = bodies.map((part) => ({ ...part, text: read(part) })).filter((part) => part.text.trim())
  const lost = bodies.some((part) => part.data?.length > MAX_DATA || (part.data === undefined && part.attachment))
  const made = (look) => {
    const out = { tree: [], paper: false, cut: lost, plain: !look, pictures: [] }
    const blank = new Blank()
    for (const [k, { html, text }] of texts.entries()) {
      const o = { forwarded, first: !out.tree.length, blank }
      // A picture's number holds in one body: each body's get a letter of their own.
      const one = html && look
        ? sanitize(text, { ...o, work, cid: (key) => (own.has(key) ? `part${own.get(key)}` : null), mark: 'pqrstuvwxy'[k] })
        : { paper: false, pictures: [], ...plainTree(html ? wordsOf(text) : text, o) }
      out.tree.push(...one.tree)
      out.paper ||= one.paper
      out.cut ||= one.cut
      out.pictures.push(...one.pictures)
    }
    return out
  }
  let out = null
  try {
    out = made(true)
  } catch (e) {
    if (!(e instanceof TooMuchWork)) throw e
  }
  if (!out || bytes(JSON.stringify(out.tree)) > MAX_BODY) {
    out = made(false)
    let size = 0
    const fits = out.tree.findIndex((n) => (size += bytes(JSON.stringify(n)) + 1) > MAX_BODY)
    if (fits >= 0) Object.assign(out, { tree: out.tree.slice(0, fits), cut: true })
  }
  const shown = new Set()
  out.pictures = out.pictures.map(({ id, web, own: part, data }) => {
    if (web) return { id, web }
    if (data !== undefined) return { id, data }
    const at = Number(part.slice(4))
    shown.add(at)
    const { data: here, attachment, size } = images[at]
    return { id, size, ...(here !== undefined ? { data: here } : { attachment: { message: message.id, attachment: attachment ?? '' } }) }
  })
  const all = [...files, ...images.filter((_, i) => !shown.has(i)).map(({ name, size }) => ({ name, size }))]
  return { ...out, files: all.slice(0, MAX_FILES), more: Math.max(0, all.length - MAX_FILES) }
}

/** A thread's messages that are mail to somebody, the oldest first: as `keptOf` has them. */
export function messagesOf(thread) {
  const labels = (m) => (Array.isArray(m.labelIds) ? m.labelIds : [])
  return (Array.isArray(thread?.messages) ? thread.messages : [])
    .filter((m) => isId(m?.id) && !labels(m).some((l) => l === 'DRAFT' || l === 'TRASH' || l === 'SPAM'))
    .sort((a, b) => Number(a.internalDate) - Number(b.internalDate))
}

/**
 * The document of a thread, or null when nothing of it can be shown.
 * @returns {{ title: string, who: string, read: boolean, history: string, left: number, messages: object[] } | null}
 *   `left`: how many older messages are not in it
 */
export function documentOf(thread) {
  const kept = keptOf(thread, '')
  if (!kept) return null
  const all = messagesOf(thread)
  const messages = []
  let room = MAX_ALL
  let steps = THREAD_STEPS
  for (const m of all.slice(-MESSAGES).reverse()) {
    const work = new Work(Math.min(STEPS, steps))
    const { left } = work
    let body
    try {
      body = bodyOf(m, work)
    } catch {
      // One message nobody can read leaves the others.
      body = { tree: [], paper: false, cut: true, plain: false, pictures: [], files: [], more: 0 }
    }
    steps -= left - work.left
    room -= bytes(JSON.stringify(body.tree))
    if (room < 0 && messages.length) break
    const labels = Array.isArray(m.labelIds) ? m.labelIds : []
    const froms = (Array.isArray(m.payload?.headers) ? m.payload.headers : []).filter((h) => String(h?.name).toLowerCase() === 'from' && typeof h.value === 'string')
    const from = addressOf(froms.map((h) => h.value).join(', '))
    const at = Number(m.internalDate)
    messages.unshift({
      id: m.id,
      who: from.name || from.address || 'Unknown sender',
      address: from.name ? from.address : '',
      mine: labels.includes('SENT') && !labels.includes('INBOX'),
      time: at > 0 && at < 8.64e15 ? new Date(at).toISOString() : null,
      ...body,
    })
  }
  return { title: kept.title, who: kept.from?.name ?? kept.from?.address ?? '', read: kept.read, history: String(thread.historyId ?? ''), left: all.length - messages.length, messages }
}

const LINE = '-----'
/** A line of a mail that looks like one of ours below is set apart, whatever dashes it is made of. */
const LIKE_OURS =
  /^(?=[-\u2010-\u2015\u2212\u2500\u2501\u30fc\ufe58\ufe63\uff0d]{5}|\((?:it is (?:too long|shown as)|this message has|left out here|the rest is)|attached, not opened|message \d+ of \d|from: the person)/gim
/** Of 1536 bytes: the size of a file for a person. */
export function sizeText(size) {
  if (size === null) return ''
  if (size < 1024) return `${size} B`
  return size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`
}

/**
 * What an agent gets: each message under a line that says which it is, the oldest first, as on the page. What is folded there, and
 * what is not there in full, is said. When it is too long for agentloft's limit, quoted mail goes first and then the oldest
 * messages, so that the newest one stays.
 */
export function itemText(doc) {
  const total = doc.messages.length + doc.left
  const one = (m, i, quotes) => {
    const newest = i === doc.messages.length - 1
    const words = textOf(m.tree, false, { quotes }).replace(LIKE_OURS, '> ')
    const named = m.files.slice(0, MAX_NAMED).map((f) => `${f.name}${f.size === null ? '' : ` (${sizeText(f.size)})`}`)
    const more = m.files.length + m.more - named.length
    return [
      `${LINE} Message ${i + 1 + doc.left} of ${total}${newest ? '' : ', folded on the page until it is opened'} ${LINE}`,
      `From: ${m.mine ? 'the person, ' : ''}${m.who}${m.address ? ` <${m.address}>` : ''}`,
      ...(m.time ? [`Sent: ${m.time.slice(0, 16).replace('T', ' ')} UTC`] : []),
      '',
      // Before them, for a long text is cut at its end.
      ...(m.plain ? ['(It is shown as words alone: its look was too much to make.)', ''] : []),
      words || '(This message has no text.)',
      ...(m.cut ? ['', '(It is too long to be shown in full. The rest is in Gmail.)'] : []),
      ...(named.length ? ['', `Attached, not opened: ${named.join(', ')}${more ? ` and ${more} more` : ''}`] : []),
      '',
    ].join('\n')
  }
  let quotes = true
  let texts = doc.messages.map((m, i) => one(m, i, true))
  const size = () => texts.reduce((n, t) => n + bytes(t) + 1, 200)
  if (size() > ITEM_BYTES) {
    quotes = false
    texts = doc.messages.map((m, i) => one(m, i, false))
  }
  let gone = doc.left
  while (texts.length > 1 && size() > ITEM_BYTES) {
    texts.shift()
    gone++
  }
  const head = [
    total === 1 ? '' : `A conversation of ${total} messages, the oldest first.`,
    gone ? `The ${gone === 1 ? 'oldest one is' : `oldest ${gone} are`} left out here: it is too long. They are in Gmail.` : '',
    quotes ? '' : 'Quoted text that is folded on the page is left out here: it is too long.',
  ].filter(Boolean)
  const text = [...head, ...(head.length ? [''] : []), ...texts].join('\n').trim()
  if (bytes(text) <= ITEM_BYTES) return text
  // A cut character at the end becomes none.
  const start = new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, ITEM_BYTES)).replace(/\ufffd$/, '')
  return `${start}\n\n(The rest is left out here: it is too long. It is in Gmail.)`
}
