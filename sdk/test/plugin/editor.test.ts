// The parts of `editor.js` that need no page: line ends kept through edits and undo, a text from the disk put in with
// small changes, the languages, the find bar's words, and what the release holds. In a page: client/e2e/editor.spec.ts.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { history, moveLineDown, moveLineUp, redo, undo } from '@codemirror/commands'
import { ensureSyntaxTree, LanguageDescription } from '@codemirror/language'
import { classHighlighter, highlightTree, tagHighlighter, tags } from '@lezer/highlight'
import { SearchQuery } from '@codemirror/search'
import { EditorSelection, EditorState, Text, Transaction, type TransactionSpec } from '@codemirror/state'
import { EDITOR_MODULES, RELEASES, SDK, releaseFolders, sortVersions } from '../../scripts/release.mjs'
import { lineBreaks, readBreaks, setBreaks, wholeText } from '../../editor/src/breaks.ts'
import { LANGUAGES, languageOf } from '../../editor/src/languages.ts'
import { anchor, marks, numbered, passageOf, placesIn, setFlash, trimmed } from '../../editor/src/notes.ts'
import { found } from '../../editor/src/search.ts'
import { changesTo, indentOf } from '../../editor/src/text.ts'

/** An editor's state without its page, with a text from the disk in it. */
class Open {
  state = EditorState.create({ extensions: [lineBreaks, history()] })
  constructor(text: string) {
    this.disk(text)
  }
  do(spec: TransactionSpec) {
    this.state = this.state.update(spec).state
  }
  disk(text: string) {
    const { plain, breaks } = readBreaks(text)
    this.do({ changes: changesTo(this.state.doc, plain), effects: setBreaks.of(breaks), annotations: Transaction.addToHistory.of(false) })
  }
  run(command: typeof undo) {
    return command({ state: this.state, dispatch: (tr) => void (this.state = tr.state) })
  }
  /** Puts `to` in place of the first `from`. */
  swap(from: string, to: string) {
    const at = this.state.doc.toString().indexOf(from)
    this.do({ changes: { from: at, to: at + from.length, insert: to }, userEvent: 'input' })
  }
  get text() {
    return wholeText(this.state)
  }
}

describe('line ends', () => {
  const FILES = ['', 'word', 'a word\n', 'a word\nb', 'a word\r\nb\r\n', 'a word\r\nb', 'a word\rb\r', 'a\r\nword\nc\r\nd\re\n\r\n\nf', '\n\n\r\n', 'a\u2028word\u0085\u0000\tb\ufeff', '\r\r\n\nword']

  it('a text comes back as it was, and one word changed changes that word alone', () => {
    for (const f of FILES) {
      const o = new Open(f)
      assert.equal(o.text, f)
      if (!f.includes('word')) continue
      o.swap('word', 'other')
      assert.equal(o.text, f.replace('word', 'other'))
      assert.ok(o.run(undo))
      assert.equal(o.text, f)
      assert.ok(o.run(redo))
      assert.equal(o.text, f.replace('word', 'other'))
    }
  })

  it('a break of the rarer kind goes with its line, and an undo brings it back', () => {
    const f = 'a\nb\r\nc\nd\ne\r\nf\n'
    const o = new Open(f)
    o.swap('b\nc\n', '')
    assert.equal(o.text, 'a\nd\ne\r\nf\n')
    o.do({ changes: { from: 0, insert: 'new\n' }, userEvent: 'input' })
    assert.equal(o.text, 'new\na\nd\ne\r\nf\n')
    // Moved by a text from the disk between the two, its place still holds.
    o.disk('top\nnew\na\nd\ne\r\nf\n')
    while (o.run(undo));
    assert.equal(o.text, 'top\na\nb\r\nc\nd\ne\r\nf\n')
  })

  it('a new line ends as most lines of its file do', () => {
    const o = new Open('a\r\nb\r\nc\n')
    o.do({ changes: { from: 1, insert: '\nx' } })
    assert.equal(o.text, 'a\r\nx\r\nb\r\nc\n')
  })

  it('a moved line takes its own end along, and undo and redo agree', () => {
    const move = (text: string, command: typeof undo, line: number) => {
      const o = new Open(text)
      o.do({ selection: EditorSelection.cursor(o.state.doc.line(line).from) })
      assert.ok(o.run(command))
      const after = o.text
      assert.ok(o.run(undo))
      assert.equal(o.text, text)
      assert.ok(o.run(redo))
      assert.equal(o.text, after)
      return after
    }
    assert.equal(move('a\r\nb\nc\nd\n', moveLineDown, 1), 'b\na\r\nc\nd\n')
    assert.equal(move('a\nb\r\nc\nd\n', moveLineDown, 1), 'b\r\na\nc\nd\n')
    assert.equal(move('a\nb\r\nc\nd\n', moveLineUp, 3), 'a\nc\nb\r\nd\n')
    // The last line has no end: the one that is last now gives its own.
    assert.equal(move('x\ny\na\r\nb', moveLineDown, 3), 'x\ny\nb\r\na')
    assert.equal(move('x\ny\na\r\nb', moveLineUp, 4), 'x\ny\nb\r\na')
  })

  it('moves of any runs of lines agree with a plain model', () => {
    let seed = 11
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n
    for (let round = 0; round < 2000; round++) {
      // Some lines are empty and some are alike.
      const lines = Array.from({ length: 2 + rnd(8) }, () => ({ text: ['', 'a', 'b', 'c'][rnd(4)]!, end: ['\n', '\n', '\r\n', '\r'][rnd(4)]! }))
      lines.at(-1)!.end = ''
      for (let i = 1; i < lines.length; i++) if (lines[i - 1]!.end === '\r' && lines[i]!.text === '' && lines[i]!.end === '\n') lines[i]!.text = 'd'
      const start = lines.map((l) => l.text + l.end).join('')
      const o = new Open(start)
      const chosen = [...new Set([rnd(lines.length), rnd(lines.length), rnd(lines.length)].slice(0, 1 + rnd(3)))].sort((a, b) => a - b)
      o.state = EditorState.create({ doc: o.state.doc, extensions: [lineBreaks, history(), EditorState.allowMultipleSelections.of(true)] })
      o.do({ effects: setBreaks.of(readBreaks(start).breaks) })
      o.do({ selection: EditorSelection.create(chosen.map((n) => EditorSelection.cursor(o.state.doc.line(n + 1).from))) })
      const up = rnd(2) === 0
      const moved = o.run(up ? moveLineUp : moveLineDown)
      // Each line with its end swaps places with the neighbour of its run.
      const want = lines.map((l) => ({ ...l }))
      const runs: [number, number][] = []
      for (const n of chosen) {
        const last = runs.at(-1)
        if (last !== undefined && n <= last[1] + 1) last[1] = n
        else runs.push([n, n])
      }
      for (const [a, b] of runs) {
        if (up ? a === 0 : b === lines.length - 1) continue
        const top = up ? a - 1 : a
        const part = want.slice(top, top + b - a + 2)
        if (up) part.push(part.shift()!)
        else part.unshift(part.pop()!)
        want.splice(top, part.length, ...part)
      }
      const none = want.findIndex((l) => l.end === '')
      if (none !== want.length - 1) [want[none]!.end, want.at(-1)!.end] = [want.at(-1)!.end, '']
      const expected = want.map((l) => l.text + l.end).join('')
      const said = JSON.stringify({ start, chosen, up })
      if (!moved) continue
      // A break that reads as one with its neighbour is not a case of this.
      if (/\r\n/.test(want.map((l) => (l.end === '\r' ? '\r' : '') + (l.text === '' && l.end === '\n' ? '\n' : '|')).join(''))) continue
      assert.equal(o.text, expected, said)
      assert.ok(o.run(undo))
      assert.equal(o.text, start, said)
      assert.ok(o.run(redo))
      assert.equal(o.text, expected, said)
    }
  })

  it('any edits and undos of any mix agree with a plain model', () => {
    let seed = 7
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n
    const BREAK = ['\n', '\r\n', '\r']
    for (let round = 0; round < 300; round++) {
      // Units: a letter, or a break as one. Two breaks never read as one here.
      const units = Array.from({ length: rnd(30) }, () => (rnd(3) === 0 ? BREAK[rnd(3)]! : 'x'))
      for (let i = 1; i < units.length; i++) if (units[i - 1]!.endsWith('\r') && units[i]!.startsWith('\n')) units[i] = 'y'
      const start = units.join('')
      const o = new Open(start)
      for (let e = 0; e < 5; e++) {
        const from = rnd(units.length + 1)
        const cut = rnd(units.length - from + 1)
        units.splice(from, cut, 'z')
        o.do({ changes: { from, to: from + cut, insert: 'z' }, userEvent: 'input' })
        assert.equal(o.text, units.join(''))
      }
      while (o.run(undo));
      assert.equal(o.text, start)
    }
  })
})

describe('a text from the disk', () => {
  it('leaves the caret at its words, and the undo with what the person typed', () => {
    const o = new Open('one\ntwo\nthree\nfour\n')
    o.swap('three', 'three and more')
    const at = o.state.doc.toString().indexOf('more')
    o.do({ selection: EditorSelection.cursor(at) })
    o.disk('zero\none\nTWO\nthree and more\nfour\nfive\n')
    assert.equal(o.state.selection.main.head, o.state.doc.toString().indexOf('more'))
    assert.ok(o.run(undo))
    assert.equal(o.text, 'zero\none\nTWO\nthree\nfour\nfive\n')
    assert.equal(o.run(undo), false, 'the text from the disk is not undone')
  })

  it('is put in quickly, also a large one that is all different', () => {
    const line = (i: number, s: string) => `${s} ${i} ${(i * 7919) % 1000}\n`
    const a = Array.from({ length: 300_000 }, (_, i) => line(i, 'abc')).join('')
    const b = Array.from({ length: 300_000 }, (_, i) => line(i * 3, 'xbz')).join('')
    const doc = Text.of(a.split('\n'))
    const t = performance.now()
    const changes = EditorState.create({ doc }).changes(changesTo(doc, b))
    assert.ok(performance.now() - t < 5000)
    assert.equal(changes.apply(doc).toString(), b)
  })
})

describe('indentation', () => {
  it('is read from the text', () => {
    const of = (s: string) => indentOf(Text.of(s.split('\n')))
    assert.equal(of(''), '  ')
    assert.equal(of('a {\n    b {\n        c\n    }\n}\nd {\n    e\n}'), '    ')
    assert.equal(of('a {\n  b\n}'), '  ')
    assert.equal(of('func a() {\n\tb()\n\tif c {\n\t\td()\n\t}\n}'), '\t')
  })
})

describe('languages', () => {
  it('a file has one by its name in any case, or by its first line', () => {
    const cases: [string, string, string | undefined][] = [
      ['a.ts', '', 'TypeScript'], ['a.d.ts', '', 'TypeScript'], ['A.TSX', '', 'TSX'], ['a.mjs', '', 'JavaScript'], ['a.json', '', 'JSON'],
      ['a.html', '', 'HTML'], ['a.css', '', 'CSS'], ['README.md', '', 'Markdown'], ['a.py', '', 'Python'], ['a.rs', '', 'Rust'], ['a.go', '', 'Go'],
      ['a.php', '', 'PHP'], ['a.sql', '', 'SQL'], ['a.yml', '', 'YAML'], ['Cargo.toml', '', 'TOML'], ['Cargo.lock', '', 'TOML'], ['a.sh', '', 'Shell'],
      ['.zshrc', '', 'Shell'], ['Dockerfile', '', 'Dockerfile'], ['Dockerfile.dev', '', 'Dockerfile'],
      ['A.java', '', 'Java'], ['a.kt', '', 'Kotlin'], ['a.c', '', 'C'], ['a.h', '', 'C'], ['a.cpp', '', 'C++'], ['a.cs', '', 'C#'], ['a.swift', '', 'Swift'],
      ['a.rb', '', 'Ruby'], ['Gemfile', '', 'Ruby'], ['a.svg', '', 'XML'], ['nginx.conf', '', 'nginx'], ['other.conf', '', undefined], ['a.patch', '', 'Diff'],
      ['build', '#!/usr/bin/env bash', 'Shell'], ['run', '#!/usr/bin/env -S python3 -I', 'Python'], ['notes.txt', 'plain', undefined], ['toml', '', undefined],
    ]
    for (const [name, first, want] of cases) assert.equal(languageOf(name, first)?.name, want, name)
  })

  it('each one loads and reads its own', async () => {
    for (const l of LANGUAGES) {
      const { language } = await l.load()
      assert.ok(language.parser.parse('a: 1\n').length > 0, l.name)
    }
    assert.equal(LanguageDescription.matchLanguageName(LANGUAGES, 'ts')?.name, 'TypeScript', 'a block of code in Markdown')
  })

  it('a block of code finds its language by the names people give it, and has its colours', async () => {
    const cases: [string, string, string][] = [
      ['java', 'Java', 'class A {}'], ['kotlin', 'Kotlin', 'fun a() = 1'], ['c', 'C', 'return 1;'], ['c++', 'C++', 'class A {};'], ['cpp', 'C++', 'class A {};'],
      ['c#', 'C#', 'class A {}'], ['csharp', 'C#', 'class A {}'], ['cs', 'C#', 'class A {}'], ['swift', 'Swift', 'let a = 1'], ['ruby', 'Ruby', 'def a; end'],
      ['rb', 'Ruby', 'def a; end'], ['xml', 'XML', '<a b="c"/>'], ['nginx', 'nginx', 'server { listen 80; }'], ['diff', 'Diff', '-a\n+b'],
      ['css', 'CSS', 'a { color: red }'], ['js', 'JavaScript', 'return 1'],
    ]
    for (const [word, want, code] of cases) {
      const is = LanguageDescription.matchLanguageName(LANGUAGES, word)
      assert.equal(is?.name, want, word)
      const { language } = await is!.load()
      let parts = 0
      highlightTree(language.parser.parse(code), classHighlighter, () => void parts++)
      assert.ok(parts > 0, `${word} has no colours`)
    }
  })

  it('PHP in a block of a Markdown file has its colours with and without its opening tag', async () => {
    const { language } = await LANGUAGES.find((l) => l.name === 'Markdown')!.load()
    const of = (state: EditorState) => {
      const tree = ensureSyntaxTree(state, state.doc.length, 10_000)
      assert.ok(tree)
      const got: string[] = []
      highlightTree(tree, tagHighlighter([{ tag: tags.keyword, class: 'keyword' }, { tag: tags.variableName, class: 'variable' }, { tag: tags.tagName, class: 'tag' }]), (from, to, is) => got.push(`${is} ${state.sliceDoc(from, to)}`))
      return got
    }
    // The language of a block is loaded once it is met, and the text is read again then.
    const read = async (doc: string) => {
      const first = EditorState.create({ doc, extensions: language })
      ensureSyntaxTree(first, doc.length, 10_000)
      await import('../../editor/src/languages/php.ts')
      await new Promise((r) => setTimeout(r))
      return EditorState.create({ doc, extensions: language })
    }
    const all = ['keyword return', 'variable $a']
    assert.deepEqual(of(await read('```php\nreturn $a;\n```\n')), all)
    assert.deepEqual(of(await read('> ```php\n> return $a;\n> ```\n')), all, 'in a quote')
    assert.deepEqual(of(await read('```php\n<?php\nreturn $a;\n```\n')), all)
    assert.deepEqual(of(await read('```php\n<p><?= $a ?></p>\n```\n')), ['tag p', 'variable $a', 'tag p'], 'a page with PHP in it')
    // The tag is typed into a block that was read before.
    const state = await read('```php\nreturn $a;\n<p>x</p>\n```\n')
    of(state)
    const typed = state.update({ changes: { from: 7, insert: '<?php ?>\n' } }).state
    assert.deepEqual(of(typed), of(EditorState.create({ doc: typed.doc, extensions: language })))
    assert.deepEqual(of(typed), ['tag p', 'tag p'])
  })
})

describe('the find bar', () => {
  const q = (search: string, over = {}) => new SearchQuery({ search, literal: true, ...over })
  const said = (state: EditorState, query: SearchQuery) => {
    const it = found(state, query)
    for (let r = it.next(); ; r = it.next()) if (r.done) return r.value
  }

  it('says which match one is on, and how many there are', () => {
    const state = EditorState.create({ doc: 'cat Cat concat\n', selection: { anchor: 4, head: 7 } })
    assert.equal(said(state, q('')), '')
    assert.equal(said(state, q('cat')), '2 of 3')
    assert.equal(said(state, q('cat', { wholeWord: true, caseSensitive: true })), '1 found')
    assert.equal(said(state, q('dog')), 'Nothing found')
    assert.equal(said(state, q('(', { regexp: true })), 'Not a valid pattern')
    assert.equal(said(EditorState.create({ doc: 'a'.repeat(5000) }), q('a')), '1000+ found')
  })

  it('finds each match once in a long text that is looked through in parts', () => {
    for (const shift of [0, 1, 2, 3]) {
      const doc = `${'.'.repeat(256 * 1024 - shift)}cat${'.'.repeat(256 * 1024 - 5)}catcat${'.'.repeat(1000)}`
      assert.equal(said(EditorState.create({ doc }), q('cat')), '3 found')
    }
    assert.equal(said(EditorState.create({ doc: 'aa'.repeat(400) + '.'.repeat(600_000) }), q('aaa')), '266 found')
  })
})

describe('notes', () => {
  const doc = (s: string) => Text.of(s.split('\n'))
  const note = (d: Text, quote: string, line: number) => {
    const from = d.toString().split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0)
    return { id: 1, number: 1, ...passageOf(d, from, from + quote.length), quote }
  }
  const text = (d: Text, m: { from: number; to: number }) => d.sliceString(m.from, m.to, '\n')

  it('a note is where it was, else at the same words nearest to there, else gone', () => {
    const was = doc('one\ntwo\nthree\ntwo\nend')
    const n = note(was, 'two', 4)
    assert.deepEqual({ ...n, id: 0, number: 0 }, { id: 0, number: 0, line: 4, column: 0, endLine: 4, endColumn: 3, quote: 'two' })
    assert.equal(anchor(was, n).from, 14)
    const more = doc('a\none\ntwo\nthree and four\ntwo\nend')
    assert.equal(more.lineAt(anchor(more, n).from).number, 3, 'the nearer of the two')
    const cut = doc('one\nTWO\nthree')
    assert.equal(anchor(cut, n).gone, true)
    assert.equal(anchor(doc(''), n).gone, true)
  })

  it('a quote that is not whole keeps the lines it spans', () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i} of a long passage`)
    const d = doc(long.join('\n'))
    const p = passageOf(d, 0, d.length)
    assert.equal(p.quote.length, 4000)
    const moved = doc(['new', ...long].join('\n'))
    const m = anchor(moved, { id: 1, number: 1, ...p })
    assert.deepEqual([m.from, m.to], [4, moved.length])
  })

  it('a long quote within one line is as long wherever the line begins now', () => {
    const long = 'x'.repeat(3996) + 'end of it'
    const p = passageOf(doc(`before ${long} after`), 7, 7 + long.length)
    assert.equal(p.quote.length, 4000)
    const now = doc(`${long} after`)
    const m = anchor(now, { id: 1, number: 1, ...p })
    assert.equal(text(now, m), long)
  })

  it('an undo brings back the whole mark of a long passage', () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i} of a long passage`).join('\n')
    const d = doc(`one\n${long}\nend`)
    let state = EditorState.create({ doc: d, extensions: [marks.init(() => ({ list: [anchor(d, { id: 1, number: 1, ...passageOf(d, 4, 4 + long.length) })], flash: null, drawn: undefined as never })), history()] })
    state = state.update({ changes: { from: 2, to: 5 + long.length }, userEvent: 'delete' }).state
    assert.equal(state.field(marks).list[0]!.gone, true)
    assert.ok(undo({ state, dispatch: (tr) => void (state = tr.state) }))
    assert.equal(text(state.doc, state.field(marks).list[0]!), long)
  })

  it('gives out where the notes are, in the order of their text, and never what they are on', () => {
    const d = doc('one\n| a | b |\n| c | d |\nend')
    const at = (id: number, number: number, from: number, to: number, gone = false) => ({ id, number, from, to, size: to - from, quote: 'q', gone })
    const list = [at(9, 2, 18, 19), at(4, 1, 20, 23), at(5, 0, 6, 7), at(6, 3, 6, 6, true)]
    assert.deepEqual(placesIn(EditorState.create({ doc: d })), [], 'an editor without notes')
    let state = EditorState.create({ doc: d, extensions: [marks.init(() => ({ list, flash: null, drawn: undefined as never }))] })
    assert.deepEqual(placesIn(state), [{ from: 6, to: 7, number: 0 }, { from: 18, to: 19, number: 2 }, { from: 20, to: 23, number: 1 }])
    assert.equal(placesIn(state.update({ selection: { anchor: 3 } }).state), placesIn(state), 'the same list while nothing changed')
    // Beside a block over the lines 2 and 3 go the numbers of the notes in it; the one being written has none yet.
    const numbers = (line: number, end: number) => numbered(state, d.line(line).from, d.line(end).to).map((m) => m.number)
    assert.deepEqual([numbers(1, 1), numbers(2, 3), numbers(2, 2), numbers(3, 4)], [[], [1, 2], [], [1, 2]])
    state = state.update({ changes: { from: 0, insert: 'zero\n' } }).state
    assert.deepEqual(placesIn(state).map((n) => n.from), [11, 23, 25])
    // Which one the person asks to see: another list, so that the page draws it anew, and again when that is over.
    const asked = state.update({ effects: setFlash.of(4) }).state
    assert.deepEqual(placesIn(asked).map((n) => n.shown), [undefined, undefined, true])
    assert.deepEqual(placesIn(asked.update({ effects: setFlash.of(null) }).state).map((n) => 'shown' in n), [false, false, false])
  })

  it('the spaces around a selection are no part of it', () => {
    const d = doc('  one\n  two  \n')
    assert.equal(text(d, trimmed(d, 0, d.length)!), 'one\n  two')
    assert.equal(trimmed(d, 0, 2), null)
  })

  it('a mark moves with its text, takes in what is typed inside, and comes back with an undo', () => {
    const d = doc('one\ntwo words\nend')
    let state = EditorState.create({ doc: d, extensions: [marks.init(() => ({ list: [{ ...anchor(d, note(d, 'two words', 2)) }], flash: null, drawn: undefined as never })), history({ newGroupDelay: 0 })] })
    const now = () => state.field(marks).list[0]!
    const change = (from: number, to: number, insert: string) => (state = state.update({ changes: { from, to, insert }, userEvent: 'input' }).state)
    change(0, 0, 'zero\n')
    assert.equal(text(state.doc, now()), 'two words')
    change(now().to, now().to, '!')
    change(now().from, now().from, '>')
    assert.equal(text(state.doc, now()), 'two words', 'beside it is not in it')
    change(now().from + 3, now().from + 4, ' more ')
    assert.equal(now().quote, 'two more words')
    state = state.update({ changes: { from: now().from - 1, to: now().to + 1 }, annotations: Transaction.userEvent.of('delete') }).state
    assert.equal(now().gone, true)
    assert.equal(now().quote, 'two more words', 'what it was on is kept')
    change(0, 0, 'top\n')
    assert.ok(undo({ state, dispatch: (tr) => void (state = tr.state) }))
    while (now().gone && undo({ state, dispatch: (tr) => void (state = tr.state) }));
    assert.equal(now().gone, false)
    assert.equal(text(state.doc, now()), 'two more words')
  })
})

describe('the release', () => {
  const dir = join(RELEASES, sortVersions(releaseFolders()).at(-1)!)
  const { editor } = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { editor: { first: number; languages: Record<string, number> } }

  it('what every file loads is under 500 kB, and each language is a file of its own', () => {
    assert.ok(editor.first < 500_000, `${editor.first} bytes`)
    assert.deepEqual(Object.keys(editor.languages), ['c', 'css', 'diff', 'dockerfile', 'go', 'html', 'javascript', 'json', 'markdown', 'nginx', 'php', 'python', 'ruby', 'rust', 'shell', 'sql', 'swift', 'toml', 'xml', 'yaml'])
  })

  it('gives out the same modules in its code, its types and its list', () => {
    const named = (s: string) => [...s.matchAll(/^export \* as (\w+) from/gm)].map((m) => m[1]).sort()
    const names = Object.keys(EDITOR_MODULES).sort()
    assert.deepEqual(named(readFileSync(join(SDK, 'editor/src/index.ts'), 'utf8')), names)
    assert.deepEqual(named(readFileSync(join(dir, 'editor.d.ts'), 'utf8')), names)
  })

  it('takes view.js as the page has it, never a copy', () => {
    assert.match(readFileSync(join(dir, 'editor.js'), 'utf8'), /from"\.\/view\.js"/)
  })

  it('carries the licence of each package in it', () => {
    const text = readFileSync(join(dir, 'editor/LICENSES.txt'), 'utf8')
    for (const p of ['@codemirror/view', '@codemirror/merge', '@lezer/php', 'style-mod', 'w3c-keyname']) assert.match(text, new RegExp(`^${p} \\d`, 'm'))
  })
})
