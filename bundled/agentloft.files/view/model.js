// The tree as rows, without a page: what is open, what each folder has, and which rows are in sight.

export const base = (path) => path.slice(path.lastIndexOf('/') + 1)
export const parent = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
export const join = (dir, name) => (dir ? `${dir}/${name}` : name)
export const under = (path, dir) => dir === '' || path === dir || path.startsWith(`${dir}/`)

/** How many entries a folder shows at first. */
export const FIRST = 1000
/** The key of the row with the name being typed: one element, whatever moves around it. */
export const EDIT = '\0edit'

/** A name and its ending apart: the name gives way before its ending does. */
export function parts(name) {
  const at = name.lastIndexOf('.')
  return at > 0 ? [name.slice(0, at), name.slice(at)] : [name, '']
}

/** The row to show once files are uploaded into `dir`, from where each is now: the file, or the folder it came in, as it is
 * called there. Null when none went. */
export function uploaded(paths, dir) {
  const first = paths.find((p) => p !== null)
  if (first === undefined) return null
  const from = dir === '' ? 0 : dir.length + 1
  const end = first.indexOf('/', from)
  return end < 0 ? first : first.slice(0, end)
}

/** The folder that takes what is dropped on a row: the row's own, or the one its file is in; '' for the empty space. */
export function takes(r) {
  if (!r || r.type === 'edit') return r ? parent(r.path) : ''
  return r.type === 'folder' ? r.path : r.type === 'file' ? parent(r.path) : (r.dir ?? '')
}

export class Tree {
  /** What each folder that was read has: `{ rows: [name, folder, ignored][], total }`, or `{ why }`. */
  lists = new Map()
  open = new Set()
  /** How many entries a folder shows, where it is not `FIRST`. */
  most = new Map()
  /** The name being typed: `{ kind: 'new', dir, folder }` or `{ kind: 'rename', path, folder }`. */
  edit = null

  /** The folders to follow: the project's own, and the open ones that are in sight. */
  dirs() {
    const out = [['', this.most.get('') ?? FIRST]]
    for (const dir of this.open) if (this.#seen(dir)) out.push([dir, this.most.get(dir) ?? FIRST])
    return out
  }

  /** Whether every folder above is open, and none of them is known not to have it. */
  #seen(dir) {
    for (let d = dir; d; d = parent(d)) {
      if (!this.open.has(d)) return false
      const list = this.lists.get(parent(d))
      if (list?.names && !list.names.has(base(d)) && list.total <= list.rows.length) return false
    }
    return true
  }

  put(dir, rows, total) {
    const names = new Map(rows.map((r) => [r[0], r[1]]))
    this.lists.set(dir, { rows, total, names })
    // What went is read anew when it is back.
    if (total <= rows.length) for (const d of [...this.lists.keys()]) if (d !== '' && parent(d) === dir && !names.has(base(d))) this.forget(d)
  }

  /** The folder went from the disk. It stays open, for when it comes back. */
  forget(dir) {
    for (const d of [...this.lists.keys()]) if (under(d, dir)) this.lists.delete(d)
  }

  /** The folder could not be read; `why` is for the person, '' when it is not there. */
  fail(dir, why) {
    if (!why || dir === '') {
      this.forget(dir)
      // Those beneath went with it, and are asked for again when it is back.
      for (const d of this.open) if (under(d, dir)) this.lists.set(d, { why: '', rows: [], total: 0 })
    }
    this.lists.set(dir, { why, rows: [], total: 0 })
  }

  /** The open folders in this one that could not be read: they may be there now. */
  failed(dir) {
    return [...this.open].filter((d) => parent(d) === dir && this.lists.get(d)?.why !== undefined)
  }

  /** `true` for a folder, `false` for a file, undefined for what is not there. */
  isFolder(path) {
    if (path === '') return true
    const kind = this.lists.get(parent(path))?.names?.get(base(path))
    return kind === undefined ? undefined : kind === 1
  }

  /** Whether there is no place any more for the name being typed. A folder above it that is not read yet does not say so. */
  lost() {
    const { edit } = this
    if (edit.kind === 'new' && this.lists.get(edit.dir)?.why !== undefined) return true
    for (let p = edit.kind === 'new' ? edit.dir : edit.path; p; p = parent(p)) {
      const list = this.lists.get(parent(p))
      if (list && (list.why !== undefined || (!list.names.has(base(p)) && list.total <= list.rows.length))) return true
    }
    return false
  }

  /** The folder that has to show more, so that the place of the name being typed is in sight; null for none. */
  short() {
    const { edit } = this
    for (let p = edit ? (edit.kind === 'new' ? edit.dir : edit.path) : ''; p; p = parent(p)) {
      const list = this.lists.get(parent(p))
      if (list?.names && !list.names.has(base(p)) && list.total > list.rows.length) return parent(p)
    }
    return null
  }

  /** Opens or closes a folder. */
  toggle(dir, on = !this.open.has(dir)) {
    if (on) this.open.add(dir)
    else this.open.delete(dir)
  }

  /** Opens a folder and those above it. */
  reach(dir) {
    for (let d = dir; d; d = parent(d)) this.open.add(d)
  }

  /** What was open under one name is open under the other. */
  renamed(from, to) {
    const move = (p) => (p !== '' && under(p, from) ? to + p.slice(from.length) : p)
    this.open = new Set([...this.open].map(move))
    this.most = new Map([...this.most].map(([d, n]) => [move(d), n]))
    this.lists = new Map([...this.lists].map(([d, l]) => [move(d), l]))
  }

  rows() {
    const out = []
    const { edit } = this
    const walk = (dir, level) => {
      const list = this.lists.get(dir)
      if (!list) return
      if (list.why !== undefined) {
        if (list.why) out.push({ key: `${dir}/\0why`, type: 'note', dir, level, text: list.why, set: 1, pos: 1 })
        return
      }
      const more = list.total > list.rows.length
      const typed = edit?.kind === 'new' && edit.dir === dir
      const set = list.rows.length + (more ? 1 : 0) + (typed ? 1 : 0)
      let pos = 0
      let asked = !typed
      const ask = () => {
        asked = true
        out.push({ key: EDIT, type: 'edit', path: join(dir, ''), folder: edit.folder, value: '', level, set, pos: ++pos })
      }
      for (const [name, folder, ignored] of list.rows) {
        // What is new goes after the folders, before the files.
        if (!folder && !asked) ask()
        const path = join(dir, name)
        if (edit?.kind === 'rename' && edit.path === path) {
          out.push({ key: EDIT, type: 'edit', path, folder: !!folder, value: name, level, set, pos: ++pos })
        } else {
          out.push({ key: path, type: folder ? 'folder' : 'file', path, name, level, open: folder ? this.open.has(path) : undefined, ignored: !!ignored, set, pos: ++pos })
        }
        if (folder && this.open.has(path)) walk(path, level + 1)
      }
      if (!asked) ask()
      if (more) out.push({ key: `${dir}/\0more`, type: 'more', dir, level, left: list.total - list.rows.length, set, pos: ++pos })
    }
    walk('', 0)
    return out
  }
}

/** What a filter found, as rows. */
export function found(files, more) {
  const set = files.length + (more ? 1 : 0)
  const out = files.map(([path, ignored], i) => ({ key: path, type: 'file', path, name: base(path), level: 0, flat: true, ignored: !!ignored, set, pos: i + 1 }))
  if (more) out.push({ key: '\0first', type: 'note', level: 0, text: `Only the first ${files.length}: type more to narrow it down`, set, pos: set })
  return out
}

/** The part of the name the filter's first word that is in it marks: `[from, to]`, or null. */
export function marked(stem, filter) {
  const low = stem.toLowerCase()
  // Some letters are longer in lower case: their places would be off.
  if (low.length !== stem.length) return null
  for (const word of filter.toLowerCase().split(/\s+/)) {
    const at = word ? low.indexOf(word) : -1
    if (at >= 0) return [at, at + word.length]
  }
  return null
}

/** The rows to draw: from, up to and not with. A few more than are in sight, for the next step of a scroll. */
export function inSight(top, height, row, count, spare = 8) {
  const from = Math.max(0, Math.floor(top / row) - spare)
  return [Math.min(from, count), Math.min(count, Math.ceil((top + height) / row) + spare)]
}

/** Where to scroll so that what was at the top stays there, after rows came or went above it. */
export function kept(before, now, top, row) {
  if (top <= 0) return 0
  const at = new Map(now.map((r, i) => [r.key, i]))
  const first = Math.floor(top / row)
  // The first one in sight that is still there; else the nearest above.
  const near = [...before.slice(first, first + 60).map((r, i) => [r, first + i]), ...before.slice(Math.max(0, first - 60), first).map((r, i, all) => [r, first - all.length + i]).toReversed()]
  for (const [r, was] of near) if (at.has(r.key)) return Math.max(0, top + (at.get(r.key) - was) * row)
  return top
}

/** Where the keys go when the row that had them is gone: the closed folder above it, else what took its place. */
export function instead(before, now, key) {
  const at = before.findIndex((r) => r.key === key)
  const path = before[at]?.path
  if (path !== undefined) for (let d = parent(path); d; d = parent(d)) if (now.some((r) => r.key === d && !r.open)) return d
  return now[Math.min(Math.max(at, 0), now.length - 1)]?.key ?? null
}

/** The next row whose name starts with what was typed, from the row that has the keys and round again. */
export function typed(rows, from, text) {
  const low = text.toLowerCase()
  // One letter goes on to the next such row; more letters may still mean this one.
  const start = from + (text.length > 1 ? 0 : 1)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[(start + i + rows.length) % rows.length]
    if (r.name?.toLowerCase().startsWith(low)) return r
  }
  return null
}

/** A name as it was typed, ready to use; null for none. */
export function cleaned(value) {
  const name = value.trim().replace(/^\/+|\/+$/g, '')
  return name === '' ? null : name
}
