// Addresses in a mail: which ones a link may have, and whether its words name another one than it goes to.

import { decode } from './entities.js'

const MAX_HREF = 2_048

/** An http(s) or mailto address as the browser would read it, or null: no `javascript:`, no user in front of the host. */
export function safeHref(raw) {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v.length > MAX_HREF || /[\p{C}\p{DI}]/u.test(v)) return null
  let u
  try {
    u = new URL(v)
  } catch {
    return null
  }
  if (u.protocol === 'mailto:') return u.href
  return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && u.href.length <= MAX_HREF ? u.href : null
}

/** An attribute as text. Some senders escape twice: `&amp;#x2192;` is meant as an arrow. */
export function attrText(value) {
  const once = decode(value ?? '')
  return /&(?:#x[0-9a-f]{1,8}|#\d{1,10}|[a-z][a-z0-9]{1,31});/i.test(once) ? decode(once) : once
}

/** Something with dots in it, and what stands before and after: `https://`, `www.`, a path. */
const DOTTED = /(https?:\/\/)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.){1,8}[\p{L}\p{N}][\p{L}\p{N}-]{0,62})(:\d{1,5})?(\/)?/giu
/** An ending that is a place on the web however it is written; of the others one in small letters, or all in large ones. */
const ENDING = /^(com|net|org|edu|gov|mil|int|info|biz|[a-z]{2}|рф|бел|укр|срб|қаз|中国|中國|公司|网络|香港|台灣|台湾|한국)$/i
/** What a file's name ends in. As the ending of an address some of these exist too, and then `/` or `www.` tells them apart. */
const FILE =
  /^(pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|rtf|od[tsp]|zip|rar|gz|tgz|tar|7z|bz2|xz|png|jpe?g|gif|svg|webp|heic|bmp|tiff?|ico|psd|ai|fig|mp[34]|m4[av]|mov|avi|mkv|wav|flac|webm|[jt]sx?|[cm]js|json|py|rb|rs|go|java|kt|swift|c|h|cc|cpp|hpp|cs|php|pl|lua|vue|html?|s?css|less|xml|ya?ml|toml|ini|cfg|conf|env|lock|sql|sh|bat|ps1?|log|diff|patch|ics|vcf|eml|msg|key|pages|numbers|epub|dmg|pkg|exe|msi|apk|iso|bin|dll|so|ttf|woff2?|ipynb)$/i
/** Where a line ends after the dot of an address. After most dots a line ends because a sentence does. */
const BROKEN = /\.[^\S\n]*\n\s*(?=(?:com|net|org|edu|gov|info|biz|io|co|de|uk|fr|eu|ru|cn|in|us)(?![\p{L}\p{N}]))/giu

/** As the browser has it, `www.` left out. */
function hostOf(name) {
  try {
    return new URL(`http://${name}/`).hostname.replace(/^www\./, '')
  } catch {
    return name.toLowerCase().replace(/^www\./, '')
  }
}

/** The addresses that words name, as a person reads them. */
function named(text) {
  const plain = text
    .normalize('NFKC')
    // A dot of another script between two letters of this one.
    .replace(/(?<=[a-z0-9])[\u3002\u00b7\u0701\u0702\u06d4](?=[a-z]{2})/gi, '.')
    // One address on two lines.
    .replace(/(?<!\s)\s+(?=\.\p{L})/gu, (gap) => (gap.includes('\n') ? '' : gap))
    .replace(BROKEN, '.')
  const out = []
  for (const [, scheme, name, port, path] of plain.matchAll(DOTTED)) {
    const last = name.slice(name.lastIndexOf('.') + 1)
    const sure = scheme || port || path || /^www\./i.test(name)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) out.push(hostOf(name))
    else if (/^\p{N}/u.test(last)) continue
    else if (sure || (!FILE.test(last) && (ENDING.test(last) || (/^[a-z][a-z0-9-]+$/.test(last) && last.length > 2) || (/^[A-Z][A-Z0-9-]+$/.test(last) && name === name.toUpperCase())))) out.push(hostOf(name))
  }
  return out
}

/**
 * Where a link goes, when its words name another address or its own has letters that may pass for others; else null. Said too often
 * it is not read any more: a file's name, two words with a dot between them, or a part of the same address do not count.
 * @param {string} href from safeHref @param {string} text its words, as they stand on the page
 */
export function elsewhere(href, text) {
  if (href.startsWith('mailto:')) {
    let to = href.slice(7).split('?')[0]
    try {
      to = decodeURIComponent(to)
    } catch {
      // As it is written.
    }
    to = to.replace(/[\p{C}\p{DI}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 254).toWellFormed()
    return !to || text.toLowerCase().includes(to.toLowerCase()) ? null : to
  }
  const host = hostOf(new URL(href).host)
  const other = named(text).some((h) => h !== host && !host.endsWith(`.${h}`) && !h.endsWith(`.${host}`))
  return other || /(^|\.)xn--/.test(host) ? host : null
}
