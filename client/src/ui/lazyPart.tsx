// A part of a screen that is a file of its own, fetched when it is first shown. When it does not come (the daemon stopped,
// or was updated and serves other files), `without` stands in its place: a part that is missing would take the whole
// window down.

import { lazy, type ComponentType } from 'react'

export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>, without: ComponentType<P>) {
  return lazy(() =>
    load().then(
      (shows) => ({ default: shows }),
      () => ({ default: without }),
    ),
  )
}
