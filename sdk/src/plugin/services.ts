// Services: one plugin provides a named contract, others use it. A contract is a set of methods, each taking one
// argument (an object) and answering with JSON.

import type { From, PluginId, ProjectId } from './from.ts'
import type { CallOptions, Json, Registration } from './handles.ts'

/** A contract as its users see it: each method takes its argument and call options, and answers a promise. */
export type ServiceClient<S> = {
  readonly [M in keyof S]: S[M] extends (args: infer A) => infer R ? (args: A, options?: CallOptions) => Promise<Awaited<R>> : never
}

/** A contract as its provider writes it: each method also gets who called. */
export type ServiceImpl<S> = {
  readonly [M in keyof S]: S[M] extends (args: infer A) => infer R ? (args: A, from: From) => R | Promise<Awaited<R>> : never
}

/** A contract nobody typed: any method, JSON in and out. */
export interface UntypedService {
  readonly [method: string]: (args: Json) => Json
}

/** Which plugin answers a service in a project, and the contract version it provides. */
export interface ServiceProvider {
  readonly plugin: PluginId
  readonly version: string
}

export interface UseOptions {
  /** An app-scoped plugin names the project; a project-scoped one is in its own. */
  readonly project?: ProjectId
}

export interface ServiceOptions extends CallOptions {
  /** An app-scoped plugin names the project; a project-scoped one is in its own. */
  readonly project?: ProjectId
}

export interface EmitOptions extends ServiceOptions {
  /** Only to this plugin, instead of every running plugin that uses the service. */
  readonly to?: PluginId
}

/** The provider of a service in a project, as `services.watch` reports it: `null` when none is on there. */
export interface ServiceAvailability {
  readonly available: ServiceProvider | null
}

export interface Services {
  /** Answers calls to a service this plugin's manifest `provides`. */
  provide<S = UntypedService>(name: string, impl: ServiceImpl<NoInfer<S>>): Registration
  /** Calls a service this plugin's manifest `uses`, answered by the project's provider. */
  use<S = UntypedService>(name: string, options?: UseOptions): ServiceClient<S>
  available(name: string, options?: ServiceOptions): Promise<ServiceProvider | null>
  /** Every provider of the service that is on in the project (for a service the manifest `collects`). */
  collect(name: string, options?: ServiceOptions): Promise<ServiceProvider[]>
  /** Hears the events of a service this plugin `uses`, while it runs (an event never starts a plugin). */
  on(name: string, handler: (event: string, data: Json, from: From) => void | Promise<void>): Registration
  /** Sends an event of a service this plugin `provides` to the running plugins that use it. */
  emit(name: string, event: string, data: Json, options?: EmitOptions): Promise<void>
  /** The project's provider, now and on every change. */
  watch(name: string, handler: (state: ServiceAvailability) => void, options?: ServiceOptions): Promise<Registration>
}
