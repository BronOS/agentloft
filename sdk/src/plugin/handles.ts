// What every call takes and what creating calls give back.

import type { CallOptions, Json, ViewHost } from './base.ts'
import type { ClientId, From, InstanceId, PlacementId, ProjectId, TerminalId } from './from.ts'

export type { BlobRef, CallOptions, Json, Registration, ViewHost } from './base.ts'

/**
 * How a view's placement ended: the person closed it, the plugin did, its project was removed, the plugin stopped,
 * or its text was sent.
 * @open
 */
export type CloseHow = 'person' | 'plugin' | 'project' | 'stopped' | 'sent'

export interface ViewClosed {
  readonly how: CloseHow
}

/**
 * Where a view's notes go by default: the agent tab it was opened from, or a new tab of an agent (an adapter's agent
 * id, with a model or the agent's own default) in the view's project. `typed` is the line the send button's direct
 * press types after the text (shown whole beside the button; at most 100 characters, else the rules of
 * `SendToAgentOptions.typed`): a press types
 * exactly it, or none without it, and the view's `onSendText` cannot change it then.
 * @input
 */
export type SendTo = (
  | { readonly terminal: TerminalId }
  | { readonly newTab: { readonly agent: string; readonly model?: string } }
) & { readonly typed?: string }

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
  /** Where the view's notes go by default (see `ViewOpenOptions.sendTo`); `null` clears it. */
  setSendTo(to: SendTo | null, options?: CallOptions): Promise<void>
}

export interface RevealOptions extends CallOptions {
  readonly client: ClientId
}

/** A terminal the plugin opened. */
export interface TerminalHandle {
  readonly terminal: TerminalId
  /** Settles when its program ends, or when its tab is closed first (then `code` is `null`). Never rejects. */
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
  /** Signals the program and its group (`TERM` by default). */
  kill(signal?: KillSignal, options?: CallOptions): Promise<void>
}

/**
 * The signals a plugin may send its programs.
 * @open
 */
export type KillSignal = 'TERM' | 'KILL' | 'INT' | 'HUP'

export interface ChildStatus {
  readonly code: number | null
  readonly signal: string | null
}

/** One window's copy of a view, as the backend sees it. */
/** One page of one of the plugin's views. Where it sits (tab, zone, …) is its placement's: `ViewHandle.host`. */
export interface ViewInstance {
  readonly instance: InstanceId
  readonly placement: PlacementId
  readonly view: string
  /** Who is looking: the person, or a guest. A guest's instance never gets the view's params. */
  readonly from: From
  /** Whether the window shows it now. */
  readonly shown: boolean
  /** Sends a message to this page only. At most 1 MiB; a top-level key starting with `$` is refused. */
  post(message: Json, options?: CallOptions): Promise<void>
}
