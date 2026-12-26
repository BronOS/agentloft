// Find and replace, over the text: the bar of the Files design. Its keys are CodeMirror's.

import { SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, search, setSearchQuery } from '@codemirror/search'
import type { EditorState, Extension } from '@codemirror/state'
import { runScopeHandlers, type EditorView, type Panel, type ViewUpdate } from '@codemirror/view'

/** Matches counted at most. */
const MOST = 1000
/** A text is counted again this long after its last change. */
const SOON = 150

/** How much of a text is looked through in one go, in characters: about 10 ms of work. */
const PART = 256 * 1024

/** What the bar says of a query, in words. It stops between parts of a long text, so typing goes on meanwhile. */
export function* found(state: EditorState, query: SearchQuery): Generator<undefined, string> {
  if (query.search === '') return ''
  if (!query.valid) return 'Not a valid pattern'
  const { from, to } = state.selection.main
  const { length } = state.doc
  // A pattern may match any length, and is quick. A match of plain text may reach a little into the next part.
  const part = query.regexp ? length + 1 : PART
  const over = query.search.length * 4
  let n = 0
  let at = 0
  for (let start = 0; start <= length && n < MOST; ) {
    const end = start + part
    const c = query.getCursor(state, start, Math.min(length, end + over))
    start = end
    for (let m = c.next(); m.done !== true && m.value.from < end; m = c.next()) {
      n++
      if (m.value.from === from && m.value.to === to) at = n
      start = Math.max(end, m.value.to)
      if (n === MOST) break
    }
    yield
  }
  if (n === 0) return 'Nothing found'
  const all = n === MOST ? `${MOST}+` : String(n)
  return at > 0 ? `${at} of ${all}` : `${all} found`
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string>, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  e.append(...children)
  return e
}

function icon(d: string): SVGElement {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', d)
  svg.append(path)
  return svg
}

function bar(view: EditorView): Panel {
  let query = getSearchQuery(view.state)
  let timer: ReturnType<typeof setTimeout> | undefined
  // `main-field`: what CodeMirror gives the keys when the bar is asked for again.
  const what = h('input', { type: 'text', placeholder: 'Find', 'aria-label': 'Find', 'main-field': 'true', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' })
  const by = h('input', { type: 'text', placeholder: 'Replace with', 'aria-label': 'Replace with', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' })
  const count = h('span', { role: 'status' })

  const press = (name: string, body: Node | string, run: () => void, quiet = false) => {
    const b = h('button', { type: 'button', ...(typeof body === 'string' && body === name ? {} : { 'aria-label': name, title: name }), ...(quiet ? { class: 'quiet' } : {}) }, body)
    b.addEventListener('click', run)
    return b
  }
  const toggle = (name: string, sign: string) => {
    const b = press(name, sign, () => {
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'))
      commit()
    }, true)
    return b
  }
  const letters = toggle('Match case', 'Aa')
  const words = toggle('Whole words', 'W')
  const pattern = toggle('Regular expression', '.*')
  const on = (b: HTMLElement) => b.getAttribute('aria-pressed') === 'true'

  const show = () => {
    if (what.value !== query.search) what.value = query.search
    if (by.value !== query.replace) by.value = query.replace
    letters.setAttribute('aria-pressed', String(query.caseSensitive))
    words.setAttribute('aria-pressed', String(query.wholeWord))
    pattern.setAttribute('aria-pressed', String(query.regexp))
    what.setAttribute('aria-invalid', String(query.search !== '' && !query.valid))
  }
  const tell = () => {
    clearTimeout(timer)
    const looking = found(view.state, query)
    const go = () => {
      const { done, value } = looking.next()
      if (!done) timer = setTimeout(go)
      else if (count.textContent !== value) count.textContent = value
    }
    timer = setTimeout(go, SOON)
  }
  function commit(): void {
    const next = new SearchQuery({ search: what.value, replace: by.value, caseSensitive: on(letters), wholeWord: on(words), regexp: on(pattern), literal: true })
    if (!next.eq(query)) view.dispatch({ effects: setSearchQuery.of(next) })
  }

  const dom = h(
    'div',
    { class: 'al-find', role: 'search', 'aria-label': 'Find in this file' },
    what,
    letters,
    words,
    pattern,
    press('Previous match', icon('M4 10l4-4 4 4'), () => void findPrevious(view), true),
    press('Next match', icon('M4 6l4 4 4-4'), () => void findNext(view), true),
    count,
    h('span', { class: 'grow' }),
    press('Close find', icon('M4 4l8 8M12 4l-8 8'), () => void closeSearchPanel(view), true),
  )
  // Replace is there only for a text that can be changed, and no text can be until it has been read.
  const replace = [by, press('Replace', 'Replace', () => void replaceNext(view)), press('Replace all', 'Replace all', () => void replaceAll(view))]
  const offer = () => {
    if (view.state.readOnly) for (const e of replace) e.remove()
    else if (by.parentNode === null) count.before(...replace)
  }
  offer()
  what.addEventListener('input', commit)
  by.addEventListener('input', commit)
  dom.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (runScopeHandlers(view, e, 'search-panel')) e.preventDefault()
    else if (e.key === 'Enter' && (e.target === what || e.target === by)) {
      e.preventDefault()
      if (e.target === by) replaceNext(view)
      else if (e.shiftKey) findPrevious(view)
      else findNext(view)
    }
  })
  show()
  tell()

  return {
    dom,
    top: true,
    mount: () => what.select(),
    update(u: ViewUpdate) {
      offer()
      const now = getSearchQuery(u.state)
      const other = !now.eq(query)
      if (other) {
        query = now
        show()
      }
      if (other || u.docChanged || u.selectionSet) tell()
    },
    destroy: () => clearTimeout(timer),
  }
}

export const find: Extension = search({ top: true, literal: true, createPanel: bar })
