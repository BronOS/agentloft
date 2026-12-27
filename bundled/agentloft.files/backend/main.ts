// The project's files for the tree in view/: this reads and follows the folders the pages have open, and does what the
// person asks for. Which folders are open, and whether what git ignores shows, is kept with the project.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type { FileEntry, From, Json, PlacementId, ViewInstance } from 'agentloft:plugin'
import { Folders } from './folders.js'
import { packed, pieces } from './rows.js'
import { base, words } from './words.js'

/** One window's tree. `dirs`: the folders it has open, each with how many entries it shows. */
type Page = { at: ViewInstance; dirs: Map<string, number>; search: AbortController | null; last: Promise<void> }

/** What a page may say. `again`: folders to read anew, though they were open before. `make` and `rename` are answered with what went wrong, if anything did. */
type Said =
  | { t: 'start' }
  | { t: 'dirs'; dirs: [string, number][]; again?: string[] }
  | { t: 'search'; words: string }
  | { t: 'open'; path: string; keep: boolean; place?: 'overlay' }
  | { t: 'openWith' | 'reveal' | 'download' | 'trash'; path: string }
  | { t: 'make'; path: string; folder: boolean; open: boolean }
  | { t: 'rename'; from: string; to: string }

const MOST_KEPT = 500
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

export default definePlugin({
  async activate(ctx) {
    const pages = new Map<ViewInstance['instance'], Page>()
    const store = ctx.storage.project()
    const [open, shown] = await Promise.all([store.get('open'), store.get('ignored')])
    let kept = Array.isArray(open?.value) ? open.value.filter((d): d is string => typeof d === 'string') : []
    let ignored = shown?.value !== false
    const warn = (e: unknown) => ctx.log.warn(e instanceof Error ? e.message : String(e))
    const keep = (key: string, value: Json) => void store.set(key, value).catch(warn)

    /** In order: a page gets a folder's state after the one before it. */
    const post = (page: Page, message: Json) => {
      page.last = page.last.then(() => page.at.post(message)).catch(warn)
      return page.last
    }

    const send = (page: Page, dir: string, names: string[] = []) => {
      const all = folders.entries(dir) as FileEntry[] | null
      const most = page.dirs.get(dir)
      if (!all || most === undefined) return
      const seen = ignored ? all : all.filter((e) => !e.ignored)
      const parts = pieces(packed(seen.slice(0, most)))
      parts.forEach((rows, i) => void post(page, { t: 'dir', dir, rows, total: seen.length, fresh: i ? [] : names, first: i === 0, last: i === parts.length - 1 }))
    }

    const folders = new Folders({
      list: (dir: string, after?: string) => ctx.files.list(dir, { ignored: true, limit: 1000, ...(after === undefined ? {} : { after }) }),
      watch: (dir: string, handler: Parameters<typeof ctx.files.watch>[1]) => ctx.files.watch(dir, handler),
      changed: (dir: string, names: string[]) => pages.forEach((p) => send(p, dir, names)),
      gone: (dir: string) => pages.forEach((p) => p.dirs.delete(dir) && void post(p, { t: 'gone', dir })),
      warn,
    })
    const follow = () => folders.keep(new Set([...pages.values()].flatMap((p) => [...p.dirs.keys()])))

    const show = (page: Page, dir: string) =>
      folders.open(dir).then(
        () => send(page, dir),
        (e: unknown) => {
          // `noRoot`: the project's own folder went.
          const gone = e instanceof AgentloftError && (e.reason === 'notFound' || e.reason === 'noRoot')
          return post(page, { t: 'failed', dir, why: !gone ? 'This folder cannot be read' : dir ? '' : 'The project’s folder is not there' })
        },
      )

    const pageOf = (at: ViewInstance): Page => {
      const page = pages.get(at.instance) ?? { at, dirs: new Map(), search: null, last: Promise.resolve() }
      pages.set(at.instance, page)
      return page
    }

    async function search(page: Page, text: string): Promise<Json> {
      page.search?.abort()
      const mine = (page.search = new AbortController())
      if (!text) return null
      try {
        const { files, more } = await ctx.files.search(text, { ignored, signal: mine.signal })
        return { files: files.map((f) => [f.path, f.ignored ? 1 : 0]), more }
      } catch (e) {
        // The person typed on.
        if (mine.signal.aborted) return null
        if (e instanceof AgentloftError && e.reason === 'tooBig') return { files: [], more: false, tooLong: true }
        throw e
      }
    }

    /** Makes a folder, and those above it, unless something has the name. */
    const folderFor = (dir: string) => ctx.files.makeFolder(dir).catch((e) => e?.reason === 'exists' || Promise.reject(e))

    /** It is said, and no longer shown: also in a folder that is not followed, and in what a filter found. */
    async function gone(page: Page, path: string) {
      void post(page, { t: 'say', text: `${base(path)} is in the Trash` })
      await folders.again(parent(path))
      for (const p of pages.values()) void post(p, { t: 'again' })
    }

    async function make(path: string, folder: boolean, openIt: boolean): Promise<Json> {
      try {
        if (folder) await ctx.files.makeFolder(path)
        else {
          if (parent(path)) await folderFor(parent(path))
          await ctx.files.write(path, '', { ifRevision: null })
        }
      } catch (e) {
        const there = e instanceof AgentloftError && ['exists', 'stale'].includes(e.reason ?? '')
        return { why: words(path, there ? { reason: 'exists' } : e) }
      }
      await folders.again(parent(path))
      if (!folder && openIt) await ctx.files.open(path, { keep: true }).catch(warn)
      return {}
    }

    /** The folder something goes to is made if it is not there, as for a new file. */
    async function rename(from: string, to: string): Promise<Json> {
      const dir = parent(to)
      if (to.startsWith(`${from}/`)) return { why: `${base(from)} cannot go into itself` }
      try {
        if (dir && dir !== parent(from)) await folderFor(dir)
      } catch (e) {
        return { why: words(dir, e) }
      }
      try {
        await ctx.files.rename(from, to)
      } catch (e) {
        const there = dir && dir !== parent(from) ? await ctx.files.stat(dir).catch(() => null) : null
        if (there && there.kind !== 'dir') return { why: `${base(dir)} is not a folder` }
        const about = e instanceof AgentloftError && e.reason === 'notFound' ? from : to
        return { why: words(about, e) }
      }
      await Promise.all([...new Set([parent(from), parent(to)])].map((dir) => folders.again(dir)))
      return {}
    }

    ctx.views.onMessage('tree', async (message, at) => {
      const page = pageOf(at)
      const said = message as unknown as Said
      const tell = (path: string) => (e: unknown) => void post(page, { t: 'say', text: words(path, e) })
      switch (said.t) {
        case 'start':
          return { open: kept, project: ctx.project?.name ?? '', folder: ctx.project?.folder ?? '' }
        case 'dirs': {
          const had = page.dirs
          page.dirs = new Map(said.dirs)
          follow()
          for (const [dir, most] of page.dirs) if (had.get(dir) !== most || said.again?.includes(dir)) void show(page, dir)
          const now = [...page.dirs.keys()].filter((d) => d !== '').slice(0, MOST_KEPT)
          if (now.join('\n') !== kept.join('\n')) keep('open', (kept = now))
          return
        }
        case 'search':
          return await search(page, said.words)
        case 'open':
          return void ctx.files.open(said.path, { keep: said.keep, ...(said.place ? { place: said.place } : {}) }).catch(tell(said.path))
        case 'openWith':
          return void ctx.files.openWith(said.path).catch(tell(said.path))
        case 'reveal':
          return void ctx.files.reveal(said.path).catch(tell(said.path))
        case 'download':
          return void ctx.transfers.offer(said.path).catch(tell(said.path))
        // Not waited for: the person may take minutes over agentloft's question, and a message is answered in seconds.
        case 'trash':
          return void ctx.files.trash(said.path).then((yes) => (yes ? gone(page, said.path) : undefined)).catch(tell(said.path))
        case 'make':
          return await make(said.path, said.folder, said.open)
        case 'rename':
          return await rename(said.from, said.to)
      }
    })

    // The buttons and the menu in the view's header. Each acts on the page in the window of the press.
    const pressed = (view: unknown, from: From) => [...pages.values()].filter((p) => p.at.placement === view && p.at.from.client === from.client)
    for (const [action, folder] of [['newFile', false], ['newFolder', true]] as const) {
      ctx.actions.on(action, async (target, from) => {
        if (!('view' in target) || from.client === undefined) return
        for (const page of pressed(target.view, from)) await post(page, { t: 'make', folder })
        // The name is typed in the page: it needs the keys.
        const handle = (await ctx.views.list({ view: 'tree' })).find((h) => h.placement === (target.view as PlacementId))
        await handle?.reveal({ client: from.client })
      })
    }
    ctx.actions.on('closeAll', (target, from) => {
      if ('view' in target) for (const page of pressed(target.view, from)) void post(page, { t: 'closeAll' })
    })
    ctx.actions.on('ignored', async () => {
      ignored = !ignored
      keep('ignored', ignored)
      for (const page of pages.values()) {
        for (const dir of page.dirs.keys()) send(page, dir)
        void post(page, { t: 'again' })
      }
      await ctx.actions.update('ignored', { pressed: ignored })
    })
    ctx.actions.on('types', () => ctx.files.showTypes())
    ctx.actions.on('show', async () => void (await ctx.views.open({ view: 'tree', host: 'zone', key: 'tree', focus: 'take' })))

    // Not waited for: the first page is drawn without them.
    void ctx.actions.update('ignored', { pressed: ignored }).catch(warn)
    void ctx.views.watch('tree', (now) => {
      const there = new Set(now.map((i) => i.instance))
      for (const [id, page] of pages) {
        if (there.has(id)) continue
        page.search?.abort()
        pages.delete(id)
      }
      follow()
    }).catch(warn)
  },
})
