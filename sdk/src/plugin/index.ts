// The backend's module, `agentloft:plugin`: the plugin's `main` default-exports `definePlugin(...)`. Keep the
// specifier external when you bundle: the host provides it, and a bundled copy breaks `instanceof AgentloftError`.

import type { AgentAdapter, Ctx } from './ctx.ts'
import type { From } from './from.ts'

export type * from './ctx.ts'
export type * from './from.ts'
export type * from './handles.ts'
export type * from './notes.ts'
export type * from './services.ts'
export type * from './well-known.ts'
export { AgentloftError } from './errors.ts'
export type { AgentloftErrorInit, ErrorCode } from './errors.ts'
export { WELL_KNOWN_SERVICES } from './well-known.ts'
export { composeNotes } from './notes.ts'

/**
 * Why the plugin is stopping.
 * @open
 */
export type StopReason = 'idle' | 'disabled' | 'update' | 'uninstall' | 'restart' | 'daemonStop'

/**
 * The answer of the "it works" check on the plugin's page.
 * @input
 */
export interface CheckResult {
  readonly ok: boolean
  /** Shown beside the result; say what to fix when it fails. */
  readonly message: string
}

/**
 * What a plugin's `main` default-exports, through `definePlugin`.
 * @input
 */
export interface PluginDefinition {
  /** Registers handlers and starts the plugin's work. Calls wait until it resolves (10 s). */
  activate(ctx: Ctx): void | Promise<void>
  /** 5 s to finish; then the plugin's processes are ended. */
  deactivate?(reason: StopReason, signal: AbortSignal): void | Promise<void>
  /** The "it works" check, 10 s. */
  check?(from: From): CheckResult | Promise<CheckResult>
  /** A setup step's button, by the step's `id` in the manifest's `setup.steps`. Counts as the person's click. */
  setup?(stepId: string, from: From): void | Promise<void>
  /** An agent adapter's side, with the manifest's `contributes.agent`. */
  readonly agent?: AgentAdapter
}

/** Marks the plugin's default export. Returns what it is given. */
export function definePlugin<P extends PluginDefinition>(plugin: P): P {
  return plugin
}
