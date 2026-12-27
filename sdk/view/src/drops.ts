// Files let go over a page are the browser's to open, in the page's place, unless something says no. The window's own guard
// sees nothing of a frame, so every document that is shown in one has this.

/** The part of a window this needs. */
export interface DragWindow {
  addEventListener(type: 'dragenter' | 'dragover' | 'drop', listener: (e: DragEvent) => void): void
}

/** Files that the page itself does nothing with go nowhere. `taken`: files are held over it; whether the window takes them. */
export function guardDrops(w: DragWindow, taken: () => boolean = () => false): void {
  for (const type of ['dragenter', 'dragover', 'drop'] as const) {
    w.addEventListener(type, (e) => {
      // A page that does something with them itself has said so.
      if (e.defaultPrevented || e.dataTransfer?.types.includes('Files') !== true) return
      const at = e.composedPath()[0] as Partial<HTMLInputElement> | undefined
      // A field for files is the browser's own to fill.
      if (!taken() && at?.tagName === 'INPUT' && at.type === 'file') return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'none'
    })
  }
}
