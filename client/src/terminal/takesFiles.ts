// Files dragged from outside onto the page: a terminal takes them, and a file dropped beside a place that takes one never
// replaces the page (a browser would open it there).

/** What was dropped, read while the browser still says it. */
export interface Dropped {
  files: File[]
  /** Folders among them: not one the browser reads as a file. */
  folders: Set<File>
}

const hasFiles = (e: DragEvent): e is DragEvent & { dataTransfer: DataTransfer } => e.dataTransfer?.types.includes('Files') === true

function read(from: DataTransfer): Dropped {
  const files: File[] = []
  const folders = new Set<File>()
  for (const item of from.items) {
    const file = item.kind === 'file' ? item.getAsFile() : null
    if (!file) continue
    files.push(file)
    if (item.webkitGetAsEntry()?.isDirectory) folders.add(file)
  }
  return { files, folders }
}

/** `el` takes files dropped on it while `can` says so, and is marked `drop` under them. */
export function takesFiles(el: HTMLElement, can: () => boolean, drop: (d: Dropped) => void): () => void {
  const mark = (on: boolean) => void el.classList.toggle('drop', on)
  const over = (e: DragEvent) => {
    if (!hasFiles(e) || !can()) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    mark(true)
  }
  const leave = (e: DragEvent) => {
    if (!(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) mark(false)
  }
  const dropped = (e: DragEvent) => {
    mark(false)
    if (!hasFiles(e) || !can()) return
    e.preventDefault()
    const d = read(e.dataTransfer)
    if (d.files.length > 0) drop(d)
  }
  el.addEventListener('dragover', over)
  el.addEventListener('dragleave', leave)
  el.addEventListener('drop', dropped)
  return () => {
    el.removeEventListener('dragover', over)
    el.removeEventListener('dragleave', leave)
    el.removeEventListener('drop', dropped)
  }
}

/** For the whole window: files nobody takes go nowhere. */
export function guardDrops(w: Window): void {
  for (const type of ['dragover', 'drop'] as const)
    w.addEventListener(type, (e) => {
      if (!hasFiles(e) || e.defaultPrevented) return
      // A field for files is the browser's own to fill.
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'none'
    })
}
