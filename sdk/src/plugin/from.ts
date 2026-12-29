// Who asked, and the opaque ids a plugin handles. Written by hand: the wire between a host and the daemon is free to
// change, the plugin API is not, so nothing here is re-exported from the generated protocol types (a check in
// deno-host proves the two still match).

import type { TerminalId } from './base.ts'

export type { TerminalId }

/** An id is opaque: compare it, store it, pass it back; never parse or build one. */
export type ProjectId = string & { readonly __brand: 'ProjectId' }
/** A plugin's id, as its manifest names it (reverse-DNS). */
export type PluginId = string & { readonly __brand: 'PluginId' }
/** A view's place in a project: a tab, a zone, a slot, an overlay or the settings page. */
export type PlacementId = number & { readonly __brand: 'PlacementId' }
/** A room's id, never reused. */
export type RoomId = number & { readonly __brand: 'RoomId' }
/** One window's copy of a placement: each window that shows a view gets its own instance. */
export type InstanceId = number & { readonly __brand: 'InstanceId' }
/** One connection of an app window or a browser tab. */
export type ClientId = number & { readonly __brand: 'ClientId' }
/** A revision of a stored value or a file: pass it back as `ifRevision` to write only over what you read. */
export type Revision = string & { readonly __brand: 'Revision' }

/**
 * Who a handler runs for, set by the daemon (never by a payload).
 * @open
 */
export type Principal = OwnerPrincipal | GuestPrincipal | AgentPrincipal | LocalShellPrincipal | PluginPrincipal

/** The person, from one of their own devices. */
export interface OwnerPrincipal {
  readonly kind: 'owner'
}

/** A guest the person invited. Agentloft 3.3 has read guests only; a write guest may come later. */
export interface GuestPrincipal {
  readonly kind: 'guest'
  readonly access: 'read' | 'write'
}

/** An agent, through `aloft` in its terminal. */
export interface AgentPrincipal {
  readonly kind: 'agent'
  readonly terminal: TerminalId
}

/** `aloft` in a shell of the person's own, outside any agentloft terminal. */
export interface LocalShellPrincipal {
  readonly kind: 'localShell'
}

/** Another plugin: through a service, or a command its child ran. */
export interface PluginPrincipal {
  readonly kind: 'plugin'
  readonly plugin: PluginId
}

/** Every handler gets one: who asked, from which window, in which project. */
export interface From {
  readonly principal: Principal
  /** The window or browser tab the request came from, when there is one. */
  readonly client?: ClientId
  readonly project?: ProjectId
  /** The plugins a service call passed through, oldest first (at most 8). For information only. */
  readonly chain?: readonly PluginId[]
  /**
   * Set when a guest's act started this call further up a service chain (the principal is then the plugin that
   * called you): the daemon narrows what you do for this call as it would for that guest.
   */
  readonly guest?: 'read' | 'write'
  /**
   * Set when the plugin that called you handed on the person's click (`{ hand: true }`): the window it was made in. It
   * allows one thing, once, within 2 s of the press: `oauth.authorize`, `views.open` with `focus: 'take'`, or
   * `views.reveal` of your own view. The principal is still the plugin that called.
   */
  readonly handed?: ClientId
  /**
   * Set when an agent's command started this call further up a service chain (the principal is then the plugin that
   * called you): the agent's terminal. The daemon says so, not the plugin. It grants you nothing. Without it, no agent's
   * command is known behind the call: also when the plugin called from work it left behind after its handler returned.
   */
  readonly agent?: TerminalId
}
