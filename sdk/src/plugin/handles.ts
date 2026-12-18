// What every call takes and what creating calls give back.

import type { ClientId, From, InstanceId, PlacementId, ProjectId, TerminalId } from './from.ts'

/** Plain JSON: what crosses a message, a stored value or a service call. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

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
export type ViewHost = 'zone' | 'slot' | 'tab' | 'overlay' | 'settings'

/**
 * How a view's placement ended: the person closed it, the plugin did, the plugin stopped, or its text was sent.
 * @open
 */
export type CloseHow = 'person' | 'plugin' | 'stopped' | 'sent'

export interface ViewClosed {
  readonly how: CloseHow
}

/** A view the plugin opened (or found with `views.list`). */
export interface ViewHandle {
  readonly placement: PlacementId
  readonly view: string
  readonly host: ViewHost
  readonly project: ProjectId
  readonly key?: string
  /** Settles once, when the placement ends. Never rejects. */
  readonly closed: Promise<ViewClosed>
  /** Closes it. A tab the person has unsaved work in asks them first; no answer in time rejects with reason `dirty`. */
  close(options?: CallOptions): Promise<void>
  /** Brings it to the front of its host, without taking focus. */
  raise(options?: CallOptions): Promise<void>
  /** Shows it and gives it focus in one window. Only in answer to that window's click. */
  reveal(options: RevealOptions): Promise<void>
  setTitle(title: string, options?: CallOptions): Promise<void>
  /** A number or a short text beside the title; `null` clears it. */
  setBadge(badge: number | string | null, options?: CallOptions): Promise<void>
  /** A short line under the title in the view's frame; `null` clears it. */
  setMeta(meta: string | null, options?: CallOptions): Promise<void>
}

export interface RevealOptions extends CallOptions {
  readonly client: ClientId
}

/** A terminal the plugin opened. */
export interface TerminalHandle {
  readonly terminal: TerminalId
  /** Settles when its program ends. Never rejects. */
  readonly ended: Promise<TerminalEnded>
}

export interface TerminalEnded {
  /** The exit code; `null` when a signal ended it or the code is unknown. */
  readonly code: number | null
}

/** A program the plugin started, with its byte streams. */
export interface Child {
  /** `null` unless it was spawned with `stdin: "pipe"`. */
  readonly stdin: WritableStream<Uint8Array> | null
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  /** Settles when it exits. Never rejects. */
  readonly status: Promise<ChildStatus>
  /** Sends a signal (`SIGTERM` by default). */
  kill(signal?: string, options?: CallOptions): Promise<void>
}

export interface ChildStatus {
  readonly code: number | null
  readonly signal: string | null
}

/** One window's copy of a view, as the backend sees it. */
export interface ViewInstance {
  readonly instance: InstanceId
  readonly placement: PlacementId
  readonly view: string
  readonly host: ViewHost
  /** Who is looking: the person, or a guest. A guest's instance never gets the view's params. */
  readonly from: From
  /** Whether the window shows it now. */
  readonly shown: boolean
  /** Sends a message to this page only. At most 1 MiB; a top-level key starting with `$` is refused. */
  post(message: Json, options?: CallOptions): Promise<void>
}
