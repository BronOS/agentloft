// Where a file is that the person dropped on the page or chose in it, for the path that is typed into a terminal. Asked here
// and at once: a file is a thing of the page's process alone. One that a script made, or that was dragged out of another
// page, is on no disk, and has no path.

export function pathOf(file: unknown, ask: (file: File) => string): string {
  try {
    const path = ask(file as File)
    return typeof path === 'string' && path.startsWith('/') ? path : ''
  } catch {
    // No file at all.
    return ''
  }
}
