// The project's files as a tree, or, with something in the filter, as the files that have it in their path. The backend
// reads and follows the open folders; this draws the rows that are in sight and says what the person does.

import { view } from '/sdk/1/view.js'
import { icon } from './icons.js'
import { closeMenu, menuOpen, openMenu } from './menu.js'
import { base, cleaned, EDIT, FIRST, found, inSight, instead, join, kept, marked, parent, parts, takes, Tree, typed, under, uploaded } from './model.js'

const at = (id) => document.getElementById(id)
const box = at('tree')
const filter = at('filter')
const nothing = at('nothing')

/** A row's height, and the room above the first one. */
const ROW = 26
const ABOVE = 2
/** Two clicks this close together on one file are a double click. */
const TWICE_MS = 450
const NEW_MS = 6000

const tree = new Tree()
let rows = []
/** The row's element, by its key. Only those in sight, the one with the keys and the one being typed in. */
const drawn = new Map()
/** The chosen row, and the one the keys are on. */
let chosen = null
let active = null
/** Something just made or renamed: it is chosen once the disk shows it. */
let coming = null
let ready = false
let folder = ''
let project = ''
/** What came to the disk lately, and what was made here. */
const fresh = new Set()
const own = new Set()
/** What the filter found; null while there is no filter. */
let results = null

// ── To the backend ──

const act = (message) => view.post(message).catch((e) => say(e.message))

let told = ''
/** Folders to be read anew: they went, or could not be read, and may be there now. */
const again = new Set()
let late = 0
/** Says which folders are open, when that changed. */
function follow(anew = false) {
  const dirs = tree.dirs()
  const now = JSON.stringify(dirs)
  const more = dirs.map(([d]) => d).filter((d) => again.has(d))
  if (!anew && now === told && !more.length) return
  told = now
  again.clear()
  view.post({ t: 'dirs', dirs, again: more }).catch(() => {
    told = ''
    for (const d of more) again.add(d)
    clearTimeout(late)
    late = setTimeout(follow, 2000)
  })
}

/** The folders that could not be read, each with how often that was and the wait until it is asked for again. */
const tries = new Map()
function tryAgain(dir) {
  const { n, wait } = tries.get(dir) ?? { n: 0, wait: null }
  // The one above tells when another folder is back; the project's own has none above it.
  if (wait !== null || (n === 5 && dir !== '')) return
  const next = setTimeout(() => {
    tries.set(dir, { n: Math.min(n + 1, 5), wait: null })
    if (tree.lists.get(dir)?.why === undefined) return
    again.add(dir)
    follow()
  }, 500 * 2 ** n)
  tries.set(dir, { n, wait: next })
}

let quiet = 0
function say(text) {
  at('say').textContent = text
  clearTimeout(quiet)
  quiet = setTimeout(() => (at('say').textContent = ''), 4000)
}

// ── Drawing ──

const hasKeys = () => box.contains(document.activeElement)

/** The rows anew, after a change of what there is. What is in sight stays where it is. */
function change() {
  const before = rows
  const had = hasKeys()
  rows = results ? found(results.files, results.more) : tree.rows()
  // Its folder, or the thing itself, went from the disk. (A folder just opened is only not read yet.)
  if (tree.edit && tree.lost()) {
    tree.edit = null
    waitingEdit = false
  }
  const top = kept(before, rows, box.scrollTop, ROW)
  box.style.setProperty('--rows', `${rows.length * ROW}px`)
  if (top !== box.scrollTop) box.scrollTop = top
  let to = null
  if (coming !== null && rows.some((r) => r.key === coming)) {
    chosen = active = to = coming
    coming = null
  } else if (!rows.some((r) => r.key === active)) active = instead(before, rows, active)
  empty()
  draw()
  if (to !== null) bring(to)
  // The element with the keys may be gone with its row.
  if (had && (to !== null || !hasKeys()) && !tree.edit) drawn.get(active)?.focus({ preventScroll: true })
}

function empty() {
  const [words, button] = nothing.children
  const none = ready && rows.length === 0
  nothing.hidden = !none
  box.hidden = none && results !== null
  if (!none) return
  words.textContent = !results ? 'There are no files here yet' : results.tooLong ? 'That is too much to look for' : 'No file has that in its path'
  button.textContent = results ? 'Clear the filter' : 'New file'
}
nothing.querySelector('button').addEventListener('click', () => {
  if (!results) return make('', false)
  clear()
  filter.focus()
})

/** Draws the rows in sight, and lets go of the others. */
function draw() {
  const [from, to] = inSight(box.scrollTop - ABOVE, box.clientHeight, ROW, rows.length)
  const here = new Set()
  const show = (i) => {
    const r = rows[i]
    here.add(r.key)
    let el = drawn.get(r.key)
    if (!el) {
      el = document.createElement('li')
      el.dataset.key = r.key
      drawn.set(r.key, el)
    }
    fill(el, r)
    el.style.transform = `translateY(${ABOVE + i * ROW}px)`
    return el
  }
  const els = []
  // The row with the keys stays there however far one scrolls: without it the keys would be nowhere.
  rows.forEach((r, i) => (i >= from && i < to) || r.key === active || r.key === EDIT ? els.push(show(i)) : null)
  for (const [key, el] of drawn) {
    if (here.has(key)) continue
    drawn.delete(key)
    el.remove()
  }
  // In the order they are read; an element that stays is not touched, so it keeps the keys.
  let next = box.firstElementChild
  for (const el of els) {
    if (el === next) next = next.nextElementSibling
    else box.insertBefore(el, next)
  }
}

const set = (el, name, value) => (value === undefined || value === null ? el.removeAttribute(name) : el.getAttribute(name) !== String(value) && el.setAttribute(name, value))

/** Makes the element say what the row is. What it holds is made anew only when that changed. */
function fill(el, r) {
  const isNew = fresh.has(r.path)
  set(el, 'class', `ti${r.ignored ? ' ignored' : ''}${isNew ? ' new' : ''}${r.type === 'more' || r.type === 'note' ? ` ${r.type}` : ''}${r.type === 'folder' && r.path === over ? ' drop' : ''}`)
  set(el, 'role', 'treeitem')
  set(el, 'aria-level', r.level + 1)
  set(el, 'aria-setsize', r.set)
  set(el, 'aria-posinset', r.pos)
  set(el, 'aria-expanded', r.type === 'folder' ? r.open : undefined)
  set(el, 'aria-selected', r.key === chosen)
  set(el, 'aria-description', isNew ? 'new' : undefined)
  set(el, 'tabindex', r.key === active ? 0 : -1)
  if (el.style.getPropertyValue('--d') !== String(r.level)) el.style.setProperty('--d', r.level)
  const what = JSON.stringify([r.type, r.path, r.text, r.left, r.flat ? filter.value : 0])
  if (r.type === 'edit' ? el.firstChild : el.dataset.what === what) return
  el.dataset.what = what
  if (r.type === 'edit') return void el.replaceChildren(gap(), icon(r.folder ? 'folder' : 'file', 'fi'), nameInput(r))
  if (r.type === 'note' || r.type === 'more') {
    const words = document.createElement('span')
    words.textContent = r.type === 'note' ? r.text : `Show more (${r.left.toLocaleString()} left)`
    return void el.replaceChildren(gap(), words)
  }
  const inside = [icon(r.type === 'folder' ? 'folder' : 'file', 'fi'), nameOf(r)]
  if (!r.flat) inside.unshift(r.type === 'folder' ? icon('chevr', 'tw') : gap())
  else {
    const dir = document.createElement('span')
    dir.className = 'at'
    dir.textContent = parent(r.path)
    inside.push(' ', dir)
  }
  const more = document.createElement('button')
  more.type = 'button'
  more.className = 'al-ghost al-icon al-small mo'
  more.tabIndex = -1
  more.title = 'Actions'
  more.setAttribute('aria-label', `${r.name}: actions`)
  more.setAttribute('aria-haspopup', 'menu')
  more.append(icon('dots'))
  // Its name for the ear is the file's, without the button's.
  el.setAttribute('aria-label', r.flat && parent(r.path) ? `${r.name} ${parent(r.path)}` : r.name)
  el.replaceChildren(...inside, more)
}

function gap() {
  const el = document.createElement('span')
  el.className = 'tw'
  return el
}

function nameOf(r) {
  const [stem, ending] = parts(r.name)
  const el = document.createElement('span')
  el.className = 'nm'
  el.title = r.path
  const first = document.createElement('span')
  const hit = r.flat ? marked(stem, filter.value) : null
  if (hit) {
    const mark = document.createElement('mark')
    mark.textContent = stem.slice(...hit)
    first.append(stem.slice(0, hit[0]), mark, stem.slice(hit[1]))
  } else first.textContent = stem
  el.append(first)
  if (ending) {
    const last = document.createElement('span')
    last.textContent = ending
    el.append(last)
  }
  return el
}

/** Scrolls a row into sight. */
function bring(key) {
  const i = rows.findIndex((r) => r.key === key)
  if (i < 0) return
  const top = i * ROW
  if (top < box.scrollTop) box.scrollTop = top
  else if (top + ROW + 2 * ABOVE > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW + 2 * ABOVE - box.clientHeight
  draw()
}

/** Puts the keys on a row. */
function go(key) {
  if (key === undefined || key === null) return
  active = key
  bring(key)
  drawn.get(key)?.focus({ preventScroll: true })
}

/** Gives an element the keys once the page has them: one that takes them itself is stopped by the window. */
function keysTo(el) {
  const give = () => {
    if (!el.isConnected) return
    el.focus({ preventScroll: true })
    const [stem] = parts(el.value)
    el.setSelectionRange(0, stem.length)
  }
  if (document.hasFocus()) give()
  else addEventListener('focus', () => setTimeout(give), { once: true })
}

box.addEventListener('scroll', draw, { passive: true })
new ResizeObserver(draw).observe(box)

// ── Names ──

/** Where something new goes: the chosen folder, or the folder the chosen file is in. */
function dirNow() {
  if (chosen === null) return ''
  if (results?.files.some(([path]) => path === chosen)) return parent(chosen)
  if (tree.isFolder(chosen) === undefined) return ''
  return tree.isFolder(chosen) ? chosen : parent(chosen)
}

function make(dir, asFolder) {
  clear()
  tree.reach(dir)
  startEdit({ kind: 'new', dir, folder: asFolder })
  follow()
}

function startEdit(edit) {
  // Another name was being typed: it is left.
  const before = drawn.get(EDIT)?.querySelector('input')
  if (tree.edit && before) leave(before)
  drawn.get(EDIT)?.replaceChildren()
  tree.edit = edit
  change()
  // A folder just opened has no rows yet: the name is asked for once it has.
  if (rows.some((r) => r.key === EDIT)) return showEdit()
  waitingEdit = true
  seek()
}
let waitingEdit = false

/** What is to be named may be past the entries its folder shows. */
function seek() {
  const dir = waitingEdit ? tree.short() : null
  if (dir !== null) more({ dir })
}

function showEdit() {
  waitingEdit = false
  bring(EDIT)
  const input = drawn.get(EDIT)?.querySelector('input')
  if (input) keysTo(input)
}

/** Until the pointer is up again, and its click was heard. */
let press = null
addEventListener(
  'pointerdown',
  () => {
    press = new Promise((up) => {
      const over = () => {
        removeEventListener('pointerup', over, true)
        removeEventListener('pointercancel', over, true)
        setTimeout(() => {
          press = null
          up()
        })
      }
      addEventListener('pointerup', over, true)
      addEventListener('pointercancel', over, true)
    })
  },
  true,
)

/** What ends the name in a field, by the field. */
const enders = new WeakMap()
const leave = (input) => enders.get(input)?.('left')

function nameInput(r) {
  const input = document.createElement('input')
  input.value = r.value
  input.setAttribute('aria-label', r.value ? `New name for ${r.value}` : r.folder ? 'Name of the new folder' : 'Name of the new file')
  input.spellcheck = false
  input.autocapitalize = 'off'
  input.autocomplete = 'off'
  const mine = tree.edit
  // As the field has it: it takes no line break, which a name may have.
  const first = input.value
  const end = (how) => {
    if (tree.edit !== mine) return
    void named(mine, r.value && input.value === first ? null : input.value, how)
  }
  enders.set(input, end)
  // Left for something else in this page. When the keys leave the page, the person may be off to copy the rest of the name:
  // it waits, and has the keys when they are back.
  const elsewhere = () => document.hasFocus() && document.activeElement !== input
  input.addEventListener('blur', () =>
    setTimeout(async () => {
      if (!elsewhere()) return
      // The rows stay where they are until the click has met its own.
      await press
      if (elsewhere()) end('left')
    }),
  )
  input.addEventListener('keydown', (e) => {
    // While an input method composes, its Enter takes a word, not the name.
    if (e.isComposing || e.keyCode === 229) return
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      end('enter')
    }
  })
  return input
}

/** The name is given (Enter), left (the keys went elsewhere) or given up (null). */
async function named(edit, value, how) {
  const name = value === null ? null : cleaned(value)
  const old = edit.kind === 'rename' ? edit.path : null
  const path = name === null ? null : join(old === null ? edit.dir : parent(old), name)
  tree.edit = null
  if (old !== null && how !== 'left') active = old
  if (path === null || path === old) {
    change()
    if (how !== 'left') go(active)
    return
  }
  own.add(path)
  // The row stays under its old name, or away, until the disk has the new one. Who went on to another row stays there.
  if (how !== 'left') coming = path
  change()
  if (how !== 'left') go(active)
  const failed = (why) => {
    own.delete(path)
    if (coming === path) coming = null
    say(why)
  }
  try {
    if (old === null) {
      const said = await view.request({ t: 'make', path, folder: edit.folder, open: how === 'enter' })
      if (said.why) return failed(said.why)
      if (edit.folder) tree.open.add(path)
      tree.reach(parent(path))
    } else {
      const said = await view.request({ t: 'rename', from: old, to: path })
      if (said.why) return failed(said.why)
      tree.renamed(old, path)
      if (chosen !== null && under(chosen, old)) chosen = path + chosen.slice(old.length)
      tree.reach(parent(path))
    }
    follow()
    change()
  } catch (e) {
    failed(e.message)
  }
}

// ── The filter ──

let asked = 0
let soon = 0
/** Whether an answer is on its way, or its question about to go. */
let busy = false
let stale = null
/** Looks for what is typed; what was found before stays until the answer. */
function look(wait) {
  clearTimeout(soon)
  clearTimeout(stale)
  stale = null
  asked++
  busy = filter.value.trim() !== ''
  if (!busy) {
    if (results) {
      results = null
      box.scrollTop = 0
      change()
      if (chosen !== null) bring(chosen)
    }
    at('count').textContent = ''
    return void view.post({ t: 'search', words: '' }).catch(() => {})
  }
  soon = setTimeout(ask, wait)
}

async function ask() {
  const words = filter.value.trim()
  const mine = asked
  try {
    const said = await view.request({ t: 'search', words })
    if (mine !== asked || said === null) return
    const first = results === null || results.words !== words
    results = { ...said, words }
    if (first) {
      // The best is first, and the keys come to it.
      box.scrollTop = 0
      active = null
    }
    change()
    at('count').textContent = said.files.length ? `${said.files.length}${said.more ? ' or more' : ''} ${said.files.length === 1 ? 'file' : 'files'}` : ''
  } catch (e) {
    if (mine === asked) say(e.message)
  } finally {
    if (mine === asked) busy = false
  }
}

/** The disk changed: what was found is looked for again. The disk may never be at rest, so this puts off no question, and
 * takes back none that is on its way. */
function lookAgain() {
  stale ??= setTimeout(() => {
    stale = null
    if (!results) return
    if (busy) return lookAgain()
    busy = true
    void ask()
  }, 300)
}

function clear() {
  if (filter.value === '' && !results) return
  filter.value = ''
  look(0)
}

filter.addEventListener('input', () => look(40))
filter.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' || e.isComposing) return
  e.preventDefault()
  go(active ?? rows[0]?.key)
})

// ── The person's acts ──

const rowAt = (target) => {
  const key = target.closest?.('.ti')?.dataset.key
  return key === undefined ? undefined : rows.find((r) => r.key === key)
}

function toggle(r) {
  tree.toggle(r.path)
  change()
  follow()
}

function more(r) {
  tree.most.set(r.dir, (tree.most.get(r.dir) ?? FIRST) * 4)
  follow()
}

let last = { key: null, at: 0 }
box.addEventListener('click', (e) => {
  const r = rowAt(e.target)
  if (!r || r.type === 'edit' || r.type === 'note') return
  if (e.target.closest('.mo')) {
    const b = e.target.closest('.mo').getBoundingClientRect()
    chosen = active = r.key
    draw()
    return menuFor(r, b.left, b.bottom)
  }
  if (r.type === 'more') return more(r)
  chosen = active = r.key
  if (r.type === 'folder') toggle(r)
  else {
    const twice = last.key === r.key && e.timeStamp - last.at < TWICE_MS
    last = { key: r.key, at: e.timeStamp }
    draw()
    void act({ t: 'open', path: r.path, keep: twice })
  }
  drawn.get(active)?.focus({ preventScroll: true })
})
// A press does not select text, and the keys come with the click.
box.addEventListener('focusin', (e) => {
  const r = rowAt(e.target)
  if (!r || r.type === 'edit' || r.key === active) return
  active = r.key
  draw()
})

let word = ''
let wordAt = 0
box.addEventListener('keydown', (e) => {
  const r = rowAt(e.target)
  if (!r || r.type === 'edit' || e.target.matches('.mo')) return
  if (e.shiftKey && e.key === 'F10') {
    e.preventDefault()
    return menuUnder(r)
  }
  if (e.ctrlKey || e.altKey || e.metaKey) return
  const i = rows.indexOf(r)
  const page = Math.max(1, Math.floor(box.clientHeight / ROW) - 1)
  const to = (n) => go(rows[Math.min(Math.max(n, 0), rows.length - 1)]?.key)
  const keys = {
    ArrowDown: () => to(i + 1),
    ArrowUp: () => to(i - 1),
    PageDown: () => to(i + page),
    PageUp: () => to(i - page),
    Home: () => to(0),
    End: () => to(rows.length - 1),
    ArrowRight: () => {
      if (r.type !== 'folder') return
      if (!r.open) toggle(r)
      else if (rows[i + 1]?.level > r.level) to(i + 1)
    },
    ArrowLeft: () => {
      if (r.type === 'folder' && r.open) toggle(r)
      else if (!r.flat) go(rows.slice(0, i).findLast((x) => x.level < r.level)?.key)
    },
    Enter: () => run(r, true),
    ' ': () => run(r, false),
    F2: () => rename(r),
  }
  // A space goes on with the name being looked for.
  const looking = word !== '' && e.timeStamp - wordAt < 700
  if (keys[e.key] && !(e.key === ' ' && looking)) {
    e.preventDefault()
    word = ''
    return keys[e.key]()
  }
  if (e.key.length !== 1 || e.isComposing) return
  e.preventDefault()
  word = looking && word !== e.key ? word + e.key : e.key
  wordAt = e.timeStamp
  go(typed(rows, i, word)?.key)
})

function run(r, keep) {
  if (r.type === 'more') return more(r)
  if (r.type === 'note') return
  chosen = r.key
  if (r.type === 'folder') return toggle(r)
  draw()
  void act({ t: 'open', path: r.path, keep })
}

function rename(r) {
  if (r.type !== 'file' && r.type !== 'folder') return
  if (r.flat) {
    // Shown at its place first: a filter's rows have no folders around them.
    clear()
    tree.reach(parent(r.path))
    follow()
  }
  chosen = active = r.path
  startEdit({ kind: 'rename', path: r.path, folder: r.type === 'folder' })
}

// ── The menu ──

const goBack = () => {
  if (!tree.edit) go(active)
}

function menuUnder(r) {
  const b = drawn.get(r.key).getBoundingClientRect()
  menuFor(r, b.left + 8, b.bottom)
}

/** The menu of a row, or of the empty space when there is none. */
function menuFor(r, x, y) {
  const path = r?.path ?? ''
  const dir = !r || r.type === 'folder' ? path : parent(path)
  const { reveal } = view
  const items = [
    ...(r?.type === 'file'
      ? [
          { icon: 'file', label: 'Open', run: () => act({ t: 'open', path, keep: true }) },
          { icon: 'stack', label: 'Open in an overlay', run: () => act({ t: 'open', path, keep: true, place: 'overlay' }) },
          { icon: 'list', label: 'Open with…', run: () => act({ t: 'openWith', path }) },
          null,
        ]
      : []),
    { icon: 'filePlus', label: 'New file', run: () => make(dir, false) },
    { icon: 'folderPlus', label: 'New folder', run: () => make(dir, true) },
    ...(view.canUpload ? uploads(dir) : []),
    ...(r
      ? [
          null,
          { icon: 'pen', label: 'Rename', key: 'F2', run: () => rename(r) },
          { icon: 'link', label: 'Copy path', run: () => copy(path) },
          // Where the file is, or, where this window cannot show that, the file itself.
          reveal
            ? { icon: 'external', label: reveal, run: () => act({ t: 'reveal', path }) }
            : { icon: 'download', label: r.type === 'folder' ? 'Download as a .zip' : 'Download', run: () => act({ t: 'download', path }) },
          null,
          { icon: 'trash', label: 'Move to Trash', danger: true, run: () => act({ t: 'trash', path }) },
        ]
      : []),
  ]
  openMenu({ x, y, label: r ? `${r.name}: actions` : 'Files: actions', items, back: goBack })
}

// ── Uploads ──

const pick = at('pick')
/** The folder that what is picked goes to. */
let into = ''

/** Files or a folder of this computer's, where the project's are on another or this is a browser. */
const uploads = (dir) => [
  { icon: 'upload', label: 'Upload files…', hint: `to ${dir ? `${dir}/` : project || base(folder)}`, run: () => choose(dir, false) },
  { icon: 'upload', label: 'Upload a folder…', run: () => choose(dir, true) },
]

/** Opens the system's dialog for them. The click on the input is the person's word for the upload. */
function choose(dir, asFolder) {
  into = dir
  pick.webkitdirectory = asFolder
  pick.value = ''
  pick.click()
}

pick.addEventListener('change', () => {
  const dir = into
  // agentloft asks about taken names, shows how far it is, and says how it ended and where the files are, also when nothing
  // came of it.
  view.upload([...pick.files], { folder: dir }).then(({ paths }) => shown(paths, dir), () => {})
})

/** Shows and chooses what came into the folder. */
function shown(paths, dir) {
  const row = uploaded(paths, dir)
  if (row === null) return
  tree.reach(dir)
  if (!tree.edit && !results) coming = row
  follow()
  change()
}

const up = at('upload')
up.append(icon('upload'))
up.addEventListener('click', () => {
  const b = up.getBoundingClientRect()
  openMenu({ x: b.right, y: b.bottom + 4, label: 'Upload', items: uploads(dirNow()), back: () => up.focus() })
})

// ── Files dragged here from outside ──

/** The folder that would take them; null while none are over the tree. */
let over = null
/** Opens the closed folder they are held over. */
let spring = 0
/** How long they are held over a closed folder until it opens. */
const SPRING_MS = 700
/** This close to an end of the tree it scrolls under them, half a row each time. */
const EDGE = 20
const SCROLL_MS = 60
/** Where they are, and since when: with no word for so long they went away, and nobody said so. */
let held = null
const HELD_MS = 1000
let scrolls = 0

function mark(dir) {
  if (dir !== over) {
    over = dir
    clearTimeout(spring)
    if (dir && !results && tree.isFolder(dir) && !tree.open.has(dir)) {
      spring = setTimeout(() => {
        tree.toggle(dir, true)
        change()
        follow()
      }, SPRING_MS)
    }
    draw()
    // Its row may be out of sight, and what a filter found has no folders.
    if (dir && !drawn.has(dir)) say(`To ${dir}/`)
  }
  // The rows are drawn anew while files are held still, as when the tree scrolls.
  box.classList.toggle('drop', dir !== null && !(dir && drawn.has(dir)))
}

/** Marks the folder under them, and says which it is. */
function pointed({ x, y }) {
  const el = since === null ? null : document.elementFromPoint(x, y)
  const dir = el?.closest('#tree, #nothing') ? takes(rowAt(el)) : null
  mark(dir)
  return dir
}

/** Scrolls by itself, not when it is asked which folder it is: the marked folder is always the one that takes them. */
function scroll() {
  const { top, bottom } = box.getBoundingClientRect()
  const way = !held || over === null || performance.now() - held.at > HELD_MS ? 0 : held.y < top + EDGE ? -1 : held.y > bottom - EDGE ? 1 : 0
  if (way === 0) {
    clearInterval(scrolls)
    scrolls = 0
    return
  }
  const was = box.scrollTop
  box.scrollTop += (way * ROW) / 2
  if (box.scrollTop === was) return
  draw()
  pointed(held)
}

view.takeDrops({
  over(x, y) {
    held = { x, y, at: performance.now() }
    const dir = pointed(held)
    if (dir !== null) scrolls ||= setInterval(scroll, SCROLL_MS)
    return dir
  },
  left() {
    held = null
    mark(null)
  },
  dropped: shown,
})

function copy(path) {
  view.copy(folder ? `${folder}/${path}` : path).then(
    () => say('Path copied'),
    (e) => say(e.message),
  )
}

box.addEventListener('contextmenu', (e) => {
  const r = rowAt(e.target)
  if (r?.type === 'edit') return
  e.preventDefault()
  const row = r?.type === 'file' || r?.type === 'folder' ? r : null
  if (row) {
    chosen = active = row.key
    draw()
    drawn.get(active)?.focus({ preventScroll: true })
  }
  // From the keys there is no place of the pointer.
  if (e.clientX === 0 && e.clientY === 0 && row) return menuUnder(row)
  const open = () => menuFor(row, e.clientX, e.clientY)
  if (e.buttons === 0) return open()
  // On a Mac the event comes with the press, and letting go would close the menu: it opens once the button is up.
  const up = () => {
    removeEventListener('pointerup', up, true)
    removeEventListener('pointercancel', up, true)
    setTimeout(open)
  }
  addEventListener('pointerup', up, true)
  addEventListener('pointercancel', up, true)
})

view.onEscape(() => {
  if (menuOpen()) closeMenu()
  else if (tree.edit) void named(tree.edit, null, 'given up')
  else if (filter.value) {
    clear()
    if (hasKeys()) go(active)
  } else return false
  return true
})

// ── From the backend ──

/** A folder's rows as they come, in pieces. */
let pieces = null
view.onMessage((m) => {
  switch (m.t) {
    case 'dir': {
      if (m.first) pieces = { dir: m.dir, rows: [], fresh: m.fresh }
      if (pieces?.dir !== m.dir) return
      for (const r of m.rows) pieces.rows.push(r)
      if (!m.last) return
      const { rows: all, fresh: names } = pieces
      pieces = null
      clearTimeout(tries.get(m.dir)?.wait)
      tries.delete(m.dir)
      tree.put(m.dir, all, m.total)
      for (const d of tree.failed(m.dir)) again.add(d)
      for (const n of names) came(join(m.dir, n))
      return arrived()
    }
    case 'failed':
      tree.fail(m.dir, m.why)
      tryAgain(m.dir)
      return arrived()
    case 'gone':
      // Nobody follows it any more. It may be another one of the same name by now, as after a build: what it had stays in
      // sight until it was read again.
      again.add(m.dir)
      return follow()
    case 'say':
      return say(m.text)
    case 'make':
      return make(dirNow(), m.folder)
    case 'closeAll':
      tree.open.clear()
      change()
      return follow()
    case 'again':
      if (results) look(0)
  }
})

/** Something new on the disk is pointed at for a while; what was made here is not. */
function came(path) {
  if (own.delete(path)) return
  fresh.add(path)
  setTimeout(() => {
    fresh.delete(path)
    draw()
  }, NEW_MS)
}

function arrived() {
  if (!ready) return start()
  // While a filter is on, the folders beneath are kept up to date and what it found is looked for again.
  if (results) lookAgain()
  change()
  // A folder that came back, or one whose folder was only now read, is open: its rows are asked for.
  follow()
  if (waitingEdit && rows.some((r) => r.key === EDIT)) showEdit()
  else seek()
}

/** When the first folders were asked for; null before that. */
let since = null
/** The first drawing waits for the folders that were open, a moment at most: they come one after another. */
function start() {
  if (ready || since === null || !tree.lists.has('')) return
  const left = 150 - (performance.now() - since)
  if (left > 0 && !tree.dirs().every(([d]) => tree.lists.has(d))) return void setTimeout(start, left)
  ready = true
  active = rows[0]?.key ?? null
  change()
  follow()
}

/** Ends the wait before the backend is asked again. */
let wake = () => {}
async function begin() {
  await view.ready
  let said = null
  for (let wait = 500; !said; wait = Math.min(wait * 2, 8000)) {
    try {
      said = await view.request({ t: 'start' })
    } catch (e) {
      say(e.message)
      await new Promise((go) => {
        wake = go
        setTimeout(go, wait)
      })
    }
  }
  folder = said.folder
  project = said.project
  up.hidden = !view.canUpload
  box.setAttribute('aria-label', said.project ? `Files of ${said.project}` : 'Files')
  tree.open = new Set(said.open)
  since = performance.now()
  follow(true)
}

// The backend starts anew with nothing: it is told what is open here.
view.onReconnect(() => {
  if (since === null) return wake()
  follow(true)
  if (results) look(0)
})
void begin()
