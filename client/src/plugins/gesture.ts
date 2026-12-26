// Whether the person just acted (a click or a key press) in this window or in a frame inside it: the client's own
// reading of `navigator.userActivation`, stamped on what a page sends. A page never says it for itself: a click inside
// a frame also activates the window that holds it, so the window can tell.

export type Activation = Pick<Navigator, 'userActivation'>

export function gesture(nav: Activation | undefined = globalThis.navigator): boolean {
  return nav?.userActivation?.isActive ?? false
}

/** The longest an act activates a window, in ms (5 s in Chromium, WebKit and Firefox). */
export const ACTIVE_MS = 5000
