// Draws the parsed reply with elements and text nodes only: nothing in a reply is ever parsed as HTML.

/** @typedef {import('./markdown.js').Block} Block */
/** @typedef {import('./markdown.js').Inline} Inline */
/** @typedef {{ createElement(tag: string): any, createTextNode(text: string): any }} Doc */

/** @param {Doc} doc @param {Inline[]} list */
function inlines(doc, list) {
  return list.map((n) => {
    if (n.t === 'text') return doc.createTextNode(n.text)
    if (n.t === 'code') {
      const c = doc.createElement('code')
      c.append(doc.createTextNode(n.text))
      return c
    }
    const el = doc.createElement(n.t)
    if (n.t === 'a') {
      el.setAttribute('href', n.href)
      el.setAttribute('title', n.href)
      el.setAttribute('rel', 'noreferrer')
      el.setAttribute('target', '_blank')
    }
    el.append(...inlines(doc, n.c))
    return el
  })
}

/** @param {Doc} doc @param {Block[]} blocks @returns {any[]} */
export function draw(doc, blocks) {
  return blocks.map((b) => {
    switch (b.t) {
      case 'hr':
        return doc.createElement('hr')
      case 'pre': {
        const pre = doc.createElement('pre')
        if (b.lang) pre.setAttribute('data-lang', b.lang)
        const code = doc.createElement('code')
        code.append(doc.createTextNode(b.text))
        pre.append(code)
        return pre
      }
      case 'ul':
      case 'ol':
      case 'quote': {
        const el = doc.createElement(b.t === 'quote' ? 'blockquote' : b.t)
        if (b.t === 'ol' && b.start !== undefined) el.setAttribute('start', String(b.start))
        el.append(...draw(doc, b.c))
        return el
      }
      default: {
        const el = doc.createElement(b.t)
        el.append(...inlines(doc, b.c))
        return el
      }
    }
  })
}

/** The text Copy as Markdown puts on the clipboard: the reply as the agent wrote it. */
export function toMarkdown(reply) {
  return reply.markdown
}
