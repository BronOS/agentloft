// The few types a plugin's backend and its pages share.

/** Plain JSON: what crosses a message, a stored value or a service call. A property set to `undefined` is left out, as `JSON.stringify` does. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json | undefined }

/** Every call takes these last. A call has a deadline: 10 s by default, 60 s at most (`oauth.authorize`: 5 min). */
export interface CallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/**
 * What `on`, `watch`, `register` and `provide` give back. Dispose it to stop listening (`using` works too);
 * everything left is released when the plugin stops.
 */
export interface Registration extends Disposable {
  dispose(): void
}

/** Bytes too large for a message (above 1 MiB), held by the daemon for an hour. Pass it in a post or a service call. */
export interface BlobRef {
  readonly id: string
  readonly size: number
  readonly type: string
}

/**
 * Where a view is shown.
 * @open
 */
export type ViewHost = 'zone' | 'slot' | 'tab' | 'overlay' | 'settings' | 'file'

/** A terminal's id, for a backend and for a page. Opaque: compare it, store it, pass it back; never parse or build one. */
export type TerminalId = number & { readonly __brand: 'TerminalId' }
