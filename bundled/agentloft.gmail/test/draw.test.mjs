// The page's own look at a tree: what is not listed there is not made, should the cleaner ever let it through.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draw } from '../views/mail/draw.js'

/** As much of a document as draw.js uses. It has no way to take HTML. */
class El {
  dataset = {}
  attrs = {}
  kids = []
  set = {}
  style = { setProperty: (k, v) => (this.set[k] = v) }
  constructor(tag) {
    this.tag = tag
  }
  append(...kids) {
    this.kids.push(...kids)
  }
  setAttribute(k, v) {
    this.attrs[k] = v
  }
}
const doc = { createElement: (t) => new El(t), createDocumentFragment: () => new El('#') }
const drawn = (tree) => {
  const links = []
  const pictures = []
  return { ...draw(tree, { link: (_, href) => links.push(href), picture: (_, id) => pictures.push(id) }, doc), links, pictures }
}

test('elements, attributes and styles that are not listed are not made', () => {
  const kids = (tree) => drawn(tree).kids
  for (const t of ['script', 'style', 'iframe', 'svg', 'math', 'form', 'input', 'button', 'link', 'meta', 'base', 'object', 'IMG', 'constructor', '__proto__', '', null, 7]) assert.deepEqual(kids([{ t, c: ['x'] }]), [], String(t))
  const [p] = kids([{ t: 'p', a: { id: 'mail', class: 'bar', onclick: 'x', href: 'https://x.org/', style: 'x', dir: 'x' }, s: { position: 'fixed', background: 'red', color: 'red', width: 'url(x)', display: 'none', 'font-family': 'x', '--al-bg': '#000000', 'margin-left': '-9px', 'background-color': '#ff0000' }, c: ['t'] }])
  assert.deepEqual([p.id, p.className, p.dir, p.attrs, p.dataset, p.set, p.kids], [undefined, undefined, undefined, {}, {}, { 'background-color': '#ff0000' }, ['t']])
  assert.deepEqual(kids([null, 7, {}, { t: 'p', c: 'x' }]).map((k) => k.kids), [[]])
})

test('a link leads to the web alone and has no address in the page; a picture has only its number', () => {
  const r = drawn([{ t: 'a', a: { href: 'javascript:x' }, c: ['a'] }, { t: 'a', a: { href: 'https://x.org/', goes: 'x.org' }, c: ['b'] }, { t: 'img', a: { alt: 'c', p: 'p1', src: 'https://x.org/i.png', w: 9e9, h: 20 } }])
  assert.deepEqual([r.links, r.pictures], [['https://x.org/'], ['p1']])
  const [bad, good, pic] = r.kids
  assert.deepEqual([bad.attrs, good.attrs, good.href, good.dataset], [{}, { role: 'link' }, undefined, { goes: 'x.org' }])
  assert.deepEqual([pic.tag, pic.src, pic.set], ['span', undefined, { '--h': '20px' }])
})

test('a width is never more than the page has at that place; a small picture shows no words', () => {
  const [box] = drawn([{ t: 'div', s: { width: '600px', 'padding-left': '20px' }, c: [{ t: 'li', a: { sign: '1.' }, c: [{ t: 'div', s: { width: '50%' }, c: [] }, { t: 'table', s: { width: '500px', 'margin-left': '4px' }, c: [{ t: 'tr', c: [{ t: 'td', s: { width: '300px' }, c: [] }] }] }] }] }]).kids
  const [half, table] = box.kids[0].kids
  assert.deepEqual([box.set.width, half.set.width, table.set.width, table.kids[0].kids[0].set.width], ['min(600px, calc(100cqi - 0px))', '50%', 'min(500px, calc(100cqi - 50px))', '300px'])
  const [small, large] = drawn([{ t: 'img', a: { alt: 'words', w: 9, small: true } }, { t: 'img', a: { alt: 'words', w: 90 } }]).kids
  assert.deepEqual([small.dataset.alt, small.attrs['aria-label'], large.dataset.alt], ['', 'words', 'words'])
})

test('depth ends', () => {
  let tree = ['x']
  for (let n = 0; n < 5_000; n++) tree = [{ t: 'div', c: tree }]
  drawn(tree)
})
