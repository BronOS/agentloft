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
