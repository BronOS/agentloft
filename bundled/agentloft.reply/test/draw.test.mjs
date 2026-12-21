// The page draws the parsed reply with elements and text nodes only: markup in a reply stays text.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draw, toMarkdown } from '../view/draw.js'
import { parse } from '../view/markdown.js'

/** Just enough of a document: elements with a tag, attributes and children; text nodes with their text. */
function doc() {
  const el = (tag) => ({
    tag,
    attrs: {},
    kids: [],
    setAttribute(k, v) {
      this.attrs[k] = String(v)
    },
    append(...n) {
      this.kids.push(...n)
    },
    set innerHTML(_) {
      throw new Error('innerHTML is never set')
    },
  })
  return { createElement: el, createTextNode: (text) => ({ text }) }
}
const html = (n) => (n.text !== undefined ? n.text.replace(/</g, '&lt;') : `<${n.tag}${Object.entries(n.attrs).map(([k, v]) => ` ${k}="${v}"`).join('')}>${n.kids.map(html).join('')}</${n.tag}>`)

test('blocks and inline marks become elements; markup in the text stays text', { timeout: 2000 }, () => {
  const d = doc()
  const out = draw(d, parse('# Done <b>x</b>\n\n- **bold** and `a<b`\n\n```ts\nlet a = 1\n```'))
  assert.deepEqual(out.map(html), [
    '<h2>Done &lt;b>x&lt;/b></h2>',
    '<ul><li><strong>bold</strong> and <code>a&lt;b</code></li></ul>',
    '<pre data-lang="ts"><code>let a = 1</code></pre>',
  ])
})

test('a numbered list starts at its own number', { timeout: 2000 }, () => {
  const d = doc()
  assert.deepEqual(draw(d, parse('3. a\n\n4. b')).map(html), ['<ol start="3"><li>a</li><li>b</li></ol>'])
  assert.deepEqual(draw(d, parse('1. a')).map(html), ['<ol><li>a</li></ol>'])
})

test('a link opens outside, with its address as its title', { timeout: 2000 }, () => {
  const d = doc()
  const [p] = draw(d, parse('see [the docs](https://example.com/a)'))
  assert.equal(html(p), '<p>see <a href="https://example.com/a" title="https://example.com/a" rel="noreferrer" target="_blank">the docs</a></p>')
})

test('Copy as Markdown gives the reply as the agent wrote it', { timeout: 2000 }, () => {
  assert.equal(toMarkdown({ markdown: '# a\n\n*b*' }), '# a\n\n*b*')
})
