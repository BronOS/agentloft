// The reply's Markdown as a tree of plain nodes: what the page draws, with no HTML from the reply ever parsed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from '../view/markdown.js'

const t = (text) => ({ t: 'text', text })

test('paragraphs: lines join, a blank line parts them', () => {
  assert.deepEqual(parse('one\ntwo\n\nthree'), [
    { t: 'p', c: [t('one two')] },
    { t: 'p', c: [t('three')] },
  ])
})

test('headings sit under the page’s own title', () => {
  assert.deepEqual(parse('# Done\n### Notes'), [
    { t: 'h2', c: [t('Done')] },
    { t: 'h4', c: [t('Notes')] },
  ])
})

test('fenced code keeps its lines as they are, inline marks included', () => {
  assert.deepEqual(parse('```ts\nconst a = **b**\n  x\n```'), [{ t: 'pre', lang: 'ts', text: 'const a = **b**\n  x' }])
})

test('an unclosed fence runs to the end', () => {
  assert.deepEqual(parse('```\nhalf'), [{ t: 'pre', lang: '', text: 'half' }])
})

test('lists, bulleted and numbered', () => {
  assert.deepEqual(parse('- a\n- b\n\n1. one\n2. two'), [
    { t: 'ul', c: [{ t: 'li', c: [t('a')] }, { t: 'li', c: [t('b')] }] },
    { t: 'ol', c: [{ t: 'li', c: [t('one')] }, { t: 'li', c: [t('two')] }] },
  ])
})

test('a loose list, with blank lines between its items, is still one list', () => {
  const li = (x) => ({ t: 'li', c: [t(x)] })
  assert.deepEqual(parse('1. one\n\n2. two\n\n\n3. three'), [{ t: 'ol', c: [li('one'), li('two'), li('three')] }])
  assert.deepEqual(parse('- a\n\n- b'), [{ t: 'ul', c: [li('a'), li('b')] }])
  // A line indented under an item, after a blank line, is more of that item; one not indented ends the list.
  assert.deepEqual(parse('1. a\n\n   more\n2. b\n\nafter'), [{ t: 'ol', c: [li('a more'), li('b')] }, { t: 'p', c: [t('after')] }])
})

test('a numbered list keeps the number it starts at', () => {
  const li = (x) => ({ t: 'li', c: [t(x)] })
  assert.deepEqual(parse('3. three\n4. four'), [{ t: 'ol', start: 3, c: [li('three'), li('four')] }])
  assert.deepEqual(parse('0. zero'), [{ t: 'ol', start: 0, c: [li('zero')] }])
})

test('inline code, bold and emphasis', () => {
  assert.deepEqual(parse('run `npm test` **now**, *please*'), [
    { t: 'p', c: [t('run '), { t: 'code', text: 'npm test' }, t(' '), { t: 'strong', c: [t('now')] }, t(', '), { t: 'em', c: [t('please')] }] },
  ])
})

test('a link is kept only for the web and mail; anything else stays text', () => {
  assert.deepEqual(parse('[docs](https://example.com/a) and [x](javascript:alert(1))'), [
    { t: 'p', c: [{ t: 'a', href: 'https://example.com/a', c: [t('docs')] }, t(' and [x](javascript:alert(1))')] },
  ])
})

test('HTML in a reply is only text', () => {
  assert.deepEqual(parse('<img src=x onerror=alert(1)>'), [{ t: 'p', c: [t('<img src=x onerror=alert(1)>')] }])
})

test('a quote and a rule', () => {
  assert.deepEqual(parse('> said\n\n---'), [{ t: 'quote', c: [{ t: 'p', c: [t('said')] }] }, { t: 'hr' }])
})

test('a table keeps its columns as written', () => {
  assert.deepEqual(parse('| a | b |\n|---|---|\n| 1 | 2 |'), [{ t: 'pre', lang: '', text: '| a | b |\n|---|---|\n| 1 | 2 |' }])
})

test('a very long reply is parsed in one pass', () => {
  const big = 'word '.repeat(200_000)
  const started = Date.now()
  parse(`${big}\n\n- ${big}`)
  assert.ok(Date.now() - started < 2000)
})

test('a reply full of unclosed marks is still one pass', () => {
  const started = Date.now()
  // Each opens a mark whose closing one never comes, so a search per mark would read to the end each time.
  for (const mark of ['[a](', '**x']) parse(`${mark} `.repeat(250_000))
  parse(`\`${'x '.repeat(500_000)}`)
  assert.ok(Date.now() - started < 2000)
})

// A reply is the agent's, and the agent reads what anyone wrote: a hostile reply must not stall the page. Each input
// below fills the adapters' cap and is parsed within a bound; the fastest of three runs, so a pause elsewhere on the
// machine is not counted.
const CAP = 256 * 1024
const fill = (head, unit, tail = '') => head + unit.repeat(Math.floor((CAP - head.length - tail.length) / unit.length)) + tail
function quick(src) {
  let best = Infinity
  let out
  for (let run = 0; run < 3; run++) {
    const started = performance.now()
    out = parse(src)
    best = Math.min(best, performance.now() - started)
  }
  assert.ok(best < 50, `parsed in ${best.toFixed(1)} ms`)
  return out
}

test('a heading with a long run of spaces before its end is quick', () => {
  const out = quick(fill('# a', ' ', 'x'))
  assert.equal(out[0].t, 'h2')
  quick(fill('# a', ' \t', '#x'))
  quick(fill('#', ' '))
})

test('a line marker before a long run of spaces and a Unicode line or paragraph separator is quick', () => {
  // A regex's . stops at U+2028 and U+2029, where \s goes on: a line holding one must not make a pattern backtrack.
  for (const sep of ['\u2028', '\u2029']) {
    for (const head of ['# ', '###### ', '- ', '* ', '+ ', '1. ', '1) ', '> ', '  - ']) {
      quick(fill(head, ' ', `a${sep}b`))
      quick(fill(head, ' \t', `a${sep}b`))
    }
    quick(fill('', `- a${sep}`))
  }
})

test('a Unicode line or paragraph separator breaks the line, and keeps the text on both sides', () => {
  const out = JSON.stringify(parse('# a\u2028b\u2029- c'))
  for (const w of ['"a"', 'b', 'c']) assert.ok(out.includes(w), out)
  assert.equal(parse('# a\u2028b')[0].t, 'h2')
})

test('a heading’s closing hashes and spaces are left out, a hash inside a word is kept', () => {
  assert.deepEqual(parse('## Notes ##  '), [{ t: 'h3', c: [t('Notes')] }])
  assert.deepEqual(parse('# C# tips'), [{ t: 'h2', c: [t('C# tips')] }])
  assert.deepEqual(parse('# issue#12'), [{ t: 'h2', c: [t('issue#12')] }])
  assert.deepEqual(parse('# ###'), [{ t: 'h2', c: [] }])
  assert.deepEqual(parse('#hashtag'), [{ t: 'p', c: [t('#hashtag')] }])
  assert.deepEqual(parse('####### seven'), [{ t: 'p', c: [t('####### seven')] }])
})

test('quotes nested thousands deep neither overflow nor stall: past a few levels the rest is the quote’s text', () => {
  const out = quick(fill('', '> ', 'deep'))
  let depth = 0
  for (let b = out[0]; b && b.t === 'quote'; b = b.c[0]) depth++
  assert.ok(depth >= 1 && depth <= 8, `${depth} levels`)
  assert.deepEqual(parse('> > two'), [{ t: 'quote', c: [{ t: 'quote', c: [{ t: 'p', c: [t('two')] }] }] }])
})

test('many opened links before one refused target are quick, and stay text', () => {
  const out = quick(fill('', '[', '](javascript:x)'))
  assert.ok(out.every((b) => b.c.every((n) => n.t === 'text')))
  quick(fill('', '[', `](javascript:${'x'.repeat(64 * 1024)})`))
  quick(fill('', '[a](', ''))
})

test('the other lines at the cap are quick too', () => {
  for (const src of [fill('```', ' ', '!'), fill('', '- ', 'x'), fill('', '**', ''), fill('', '`', ''), fill('', '| a ', ''), fill('', '1. ', '')]) quick(src)
})
