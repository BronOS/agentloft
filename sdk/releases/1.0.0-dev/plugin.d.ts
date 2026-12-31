// agentloft plugin API 1.0.0-dev: the types of "agentloft:plugin". Point the specifier at this file (tsconfig
// "paths", or deno.json "imports") to type-check a plugin's backend; the host provides the module itself.

/** Plain JSON: what crosses a message, a stored value or a service call. A property set to `undefined` is left out, as `JSON.stringify` does. */
export type Json = null | boolean | number | string | readonly Json[] | {
    readonly [key: string]: Json | undefined;
};
/** Every call takes these last. A call has a deadline: 10 s by default, 60 s at most (`oauth.authorize`: 5 min). */
export interface CallOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}
/**
 * What `on`, `watch`, `register` and `provide` give back. Dispose it to stop listening (`using` works too);
 * everything left is released when the plugin stops.
 */
export interface Registration extends Disposable {
    dispose(): void;
}
/** Bytes too large for a message (above 1 MiB), held by the daemon for an hour. Pass it in a post or a service call. */
export interface BlobRef {
    readonly id: string;
    readonly size: number;
    readonly type: string;
}
/**
 * Where a view is shown.
 * @open
 */
export type ViewHost = 'zone' | 'slot' | 'tab' | 'overlay' | 'settings' | 'file';
/** A terminal's id, for a backend and for a page. Opaque: compare it, store it, pass it back; never parse or build one. */
export type TerminalId = number & {
    readonly __brand: 'TerminalId';
};

/** An id is opaque: compare it, store it, pass it back; never parse or build one. */
export type ProjectId = string & {
    readonly __brand: 'ProjectId';
};
/** A plugin's id, as its manifest names it (reverse-DNS). */
export type PluginId = string & {
    readonly __brand: 'PluginId';
};
/** A view's place in a project: a tab, a zone, a slot, an overlay or the settings page. */
export type PlacementId = number & {
    readonly __brand: 'PlacementId';
};
/** A room's id, never reused. */
export type RoomId = number & {
    readonly __brand: 'RoomId';
};
/** One window's copy of a placement: each window that shows a view gets its own instance. */
export type InstanceId = number & {
    readonly __brand: 'InstanceId';
};
/** One connection of an app window or a browser tab. */
export type ClientId = number & {
    readonly __brand: 'ClientId';
};
/** A revision of a stored value or a file: pass it back as `ifRevision` to write only over what you read. */
export type Revision = string & {
    readonly __brand: 'Revision';
};
/**
 * Who a handler runs for, set by the daemon (never by a payload).
 * @open
 */
export type Principal = OwnerPrincipal | GuestPrincipal | AgentPrincipal | LocalShellPrincipal | PluginPrincipal;
/** The person, from one of their own devices. */
export interface OwnerPrincipal {
    readonly kind: 'owner';
}
/** A guest the person invited. Agentloft 3.3 has read guests only; a write guest may come later. */
export interface GuestPrincipal {
    readonly kind: 'guest';
    readonly access: 'read' | 'write';
}
/** An agent, through `aloft` in its terminal. */
export interface AgentPrincipal {
    readonly kind: 'agent';
    readonly terminal: TerminalId;
}
/** `aloft` in a shell of the person's own, outside any agentloft terminal. */
export interface LocalShellPrincipal {
    readonly kind: 'localShell';
}
/** Another plugin: through a service, or a command its child ran. */
export interface PluginPrincipal {
    readonly kind: 'plugin';
    readonly plugin: PluginId;
}
/** Every handler gets one: who asked, from which window, in which project. */
export interface From {
    readonly principal: Principal;
    /** The window or browser tab the request came from, when there is one. */
    readonly client?: ClientId;
    readonly project?: ProjectId;
    /** The plugins a service call passed through, oldest first (at most 8). For information only. */
    readonly chain?: readonly PluginId[];
    /**
     * Set when a guest's act started this call further up a service chain (the principal is then the plugin that
     * called you): the daemon narrows what you do for this call as it would for that guest.
     */
    readonly guest?: 'read' | 'write';
    /**
     * Set when the plugin that called you handed on the person's click (`{ hand: true }`): the window it was made in. It
     * allows one thing, once, within 2 s of the press: `oauth.authorize`, `views.open` with `focus: 'take'`, or
     * `views.reveal` of your own view. The principal is still the plugin that called.
     */
    readonly handed?: ClientId;
    /**
     * Set when an agent's command started this call further up a service chain (the principal is then the plugin that
     * called you): the agent's terminal. The daemon says so, not the plugin. It grants you nothing. Without it, no agent's
     * command is known behind the call: also when the plugin called from work it left behind after its handler returned.
     */
    readonly agent?: TerminalId;
}

/**
 * Closed within a major: a new code would be a breaking change.
 * - `refused`: no right, or the target is unknown or not yours (the same answer, on purpose).
 * - `badParams`: the call itself is wrong; the message says which value.
 * - `limited`: a cap was reached; nothing was cut. `retryMs` says when to try again, when it is known.
 * - `failed`: the work ran and failed.
 * - `timeout`: the deadline passed.
 * - `cancelled`: the caller's signal aborted it, or the plugin is stopping.
 * - `unavailable`: nothing can answer now (no provider, the secret store is locked, not built in this version).
 */
export type ErrorCode = 'refused' | 'badParams' | 'limited' | 'failed' | 'timeout' | 'cancelled' | 'unavailable';
/**
 * The optional parts of an error.
 * @input
 */
export interface AgentloftErrorInit {
    /** More detail, for code to branch on: an open set of words such as `locked`, `dirty`, `noGesture`. */
    readonly reason?: string;
    /** With `limited`: milliseconds until the call may succeed. */
    readonly retryMs?: number;
}
export declare class AgentloftError extends Error {
    readonly code: ErrorCode;
    readonly reason?: string;
    readonly retryMs?: number;
    constructor(code: ErrorCode, message: string, init?: AgentloftErrorInit);
    /** True for an `AgentloftError`, even one from another copy of this module (`instanceof` is not, across copies). */
    static is(e: unknown): e is AgentloftError;
}

/**
 * How a view's placement ended: the person closed it, the plugin did, its project was removed, the plugin stopped,
 * or its text was sent.
 * @open
 */
export type CloseHow = 'person' | 'plugin' | 'project' | 'stopped' | 'sent';
export interface ViewClosed {
    readonly how: CloseHow;
}
/**
 * Where a view's notes go by default: the agent tab it was opened from, or a new tab of an agent (an adapter's agent
 * id, with a model or the agent's own default) in the view's project. `typed` is the line the send button's direct
 * press types after the text (shown whole beside the button; at most 100 characters, else the rules of
 * `SendToAgentOptions.typed`): a press types
 * exactly it, or none without it, and the view's `onSendText` cannot change it then.
 * @input
 */
export type SendTo = ({
    readonly terminal: TerminalId;
} | {
    readonly newTab: {
        readonly agent: string;
        readonly model?: string;
    };
}) & {
    readonly typed?: string;
};
/** A view the plugin opened (or found with `views.list`). */
export interface ViewHandle {
    readonly placement: PlacementId;
    readonly view: string;
    readonly host: ViewHost;
    readonly project: ProjectId;
    readonly key?: string;
    /** Settles once, when the placement ends. Never rejects. */
    readonly closed: Promise<ViewClosed>;
    /** Closes it. A tab the person has unsaved work in asks them first; no answer in time rejects with reason `dirty`. */
    close(options?: CallOptions): Promise<void>;
    /** Brings it to the front of its host, without taking focus. */
    raise(options?: CallOptions): Promise<void>;
    /** Shows it and gives it focus in one window. Only in answer to that window's click. */
    reveal(options: RevealOptions): Promise<void>;
    setTitle(title: string, options?: CallOptions): Promise<void>;
    /** A number or a short text beside the title; `null` clears it. */
    setBadge(badge: number | string | null, options?: CallOptions): Promise<void>;
    /** A short line under the title in the view's frame; `null` clears it. */
    setMeta(meta: string | null, options?: CallOptions): Promise<void>;
    /** Where the view's notes go by default (see `ViewOpenOptions.sendTo`); `null` clears it. */
    setSendTo(to: SendTo | null, options?: CallOptions): Promise<void>;
}
export interface RevealOptions extends CallOptions {
    readonly client: ClientId;
}
/** A terminal the plugin opened. */
export interface TerminalHandle {
    readonly terminal: TerminalId;
    /** Settles when its program ends, or when its tab is closed first (then `code` is `null`). Never rejects. */
    readonly ended: Promise<TerminalEnded>;
}
export interface TerminalEnded {
    /** The exit code; `null` when a signal ended it or the code is unknown. */
    readonly code: number | null;
}
/** A program the plugin started, with its byte streams. */
export interface Child {
    /** `null` unless it was spawned with `stdin: "pipe"`. */
    readonly stdin: WritableStream<Uint8Array> | null;
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    /** Settles when it exits. Never rejects. */
    readonly status: Promise<ChildStatus>;
    /** Signals the program and its group (`TERM` by default). */
    kill(signal?: KillSignal, options?: CallOptions): Promise<void>;
}
/**
 * The signals a plugin may send its programs.
 * @open
 */
export type KillSignal = 'TERM' | 'KILL' | 'INT' | 'HUP';
export interface ChildStatus {
    readonly code: number | null;
    readonly signal: string | null;
}
/** One window's copy of a view, as the backend sees it. */
/** One page of one of the plugin's views. Where it sits (tab, zone, …) is its placement's: `ViewHandle.host`. */
export interface ViewInstance {
    readonly instance: InstanceId;
    readonly placement: PlacementId;
    readonly view: string;
    /** Who is looking: the person, or a guest. A guest's instance never gets the view's params. */
    readonly from: From;
    /** Whether the window shows it now. */
    readonly shown: boolean;
    /** Sends a message to this page only. At most 1 MiB; a top-level key starting with `$` is refused. */
    post(message: Json, options?: CallOptions): Promise<void>;
}

export interface ServiceCallOptions extends CallOptions {
    /**
     * Hands on the person's click this call answers: the provider may then start its own sign-in, or bring its own view to
     * the front, once, within 2 s of the press. The click is used up here, also for a link of your page's. Without the
     * person's own fresh click, or after a link was opened for it, the call is refused with the reason `noClick`, and the
     * provider is not called.
     */
    readonly hand?: boolean;
}
/** A contract as its users see it: each method takes its argument and call options, and answers a promise. */
export type ServiceClient<S> = {
    readonly [M in keyof S]: S[M] extends (args: infer A) => infer R ? (args: A, options?: ServiceCallOptions) => Promise<Awaited<R>> : never;
};
/** A contract as its provider writes it: each method also gets who called. */
export type ServiceImpl<S> = {
    readonly [M in keyof S]: S[M] extends (args: infer A) => infer R ? (args: A, from: From) => R | Promise<Awaited<R>> : never;
};
/** A contract nobody typed: any method, JSON in and out. */
export interface UntypedService {
    readonly [method: string]: (args: Json) => Json;
}
/** Which plugin answers a service in a project, and the contract version it provides. */
export interface ServiceProvider {
    readonly plugin: PluginId;
    /** The plugin's name, as the person approved it: to show, not to tell two apart. */
    readonly name: string;
    readonly version: string;
}
export interface UseOptions {
    /** An app-scoped plugin names the project; a project-scoped one is in its own. */
    readonly project?: ProjectId;
    /**
     * This provider, instead of the project's pick: any that `collect` lists, for a service the manifest `collects`. Any
     * other is refused with the reason `noProvider`.
     */
    readonly to?: PluginId;
}
export interface ServiceOptions extends CallOptions {
    /** An app-scoped plugin names the project; a project-scoped one is in its own. */
    readonly project?: ProjectId;
}
export interface EmitOptions extends ServiceOptions {
    /** Only to this plugin, instead of every running plugin that uses the service. */
    readonly to?: PluginId;
}
/** The provider of a service in a project, as `services.watch` reports it: `null` when none is on there. */
export interface ServiceAvailability {
    readonly available: ServiceProvider | null;
}
export interface Services {
    /** Answers calls to a service this plugin's manifest `provides`. */
    provide<S = UntypedService>(name: string, impl: ServiceImpl<NoInfer<S>>): Registration;
    /** Calls a service this plugin's manifest `uses`, answered by the project's provider, or one it `collects`, with `to`. */
    use<S = UntypedService>(name: string, options?: UseOptions): ServiceClient<S>;
    available(name: string, options?: ServiceOptions): Promise<ServiceProvider | null>;
    /** Every provider of the service that is on in the project (for a service the manifest `collects`). */
    collect(name: string, options?: ServiceOptions): Promise<ServiceProvider[]>;
    /** Hears the events of a service this plugin `uses`, while it runs (an event never starts a plugin). */
    on(name: string, handler: (event: string, data: Json, from: From) => void | Promise<void>): Registration;
    /** Sends an event of a service this plugin `provides` to the running plugins that use it. */
    emit(name: string, event: string, data: Json, options?: EmitOptions): Promise<void>;
    /** The project's provider, now and on every change. */
    watch(name: string, handler: (state: ServiceAvailability) => void, options?: ServiceOptions): Promise<Registration>;
}

/** The `file-opener` service, 1.0: shows a file, at a line and column when given. */
export interface FileOpener {
    open(args: FileLocation): null;
}
/** The `editor` service, 1.0: the same as `file-opener`, for a plugin that edits. */
export interface Editor {
    open(args: FileLocation): null;
}
/**
 * A file, and where in it.
 * @input
 */
export interface FileLocation {
    /** Absolute, or relative to the project's folder. */
    readonly path: string;
    /** 1-based. */
    readonly line?: number;
    /** 1-based. */
    readonly col?: number;
}
/** Core's `file` overlay type: any plugin may open an overlay of it, and any may put an action on it. */
export interface FileOverlay {
    readonly type: 'file';
    readonly data: {
        readonly path: string;
    };
}
/** The names of the well-known contracts, for `services.use` and the manifest. */
export declare const WELL_KNOWN_SERVICES: {
    readonly fileOpener: 'file-opener';
    readonly editor: 'editor';
};

export interface Ctx {
    /** This plugin, as installed. */
    readonly plugin: PluginInfo;
    /** The project a project-scoped plugin runs in; absent for an app-scoped plugin, which names a project per call. */
    readonly project?: ProjectInfo;
    /** Lines in the plugin's log (its page in settings shows the tail). `console.*` lands there too. */
    readonly log: Log;
    /** Who the code now running acts for: the `From` of the handler it was called from, or `null` for the plugin's own work. */
    origin(): From | null;
    /** A notice in the person's windows. 6 a minute. Needs `notify` in the manifest's `protocol` list. */
    notify(text: string, options?: NotifyOptions): Promise<void>;
    readonly lifecycle: Lifecycle;
    readonly storage: Storage;
    readonly secrets: Secrets;
    readonly settings: Settings;
    readonly oauth: OAuth;
    readonly services: Services;
    readonly views: Views;
    readonly actions: Actions;
    readonly terminals: Terminals;
    readonly processes: Processes;
    readonly commands: Commands;
    readonly timers: Timers;
    readonly transfers: Transfers;
    readonly projects: Projects;
    readonly files: Files;
    readonly net: Net;
    readonly links: Links;
    readonly blobs: Blobs;
    /** The coding agents: which can start, which run, sending them text. */
    readonly agents: Agents;
    /** Rooms, where agents message each other and share documents. */
    readonly rooms: Rooms;
}
export interface PluginInfo {
    readonly id: PluginId;
    readonly version: string;
    /** The SDK version of the host library running this plugin. */
    readonly sdk: string;
    /** The plugin's own folder: the one place it may read and write with Deno's own file calls. */
    readonly dataDir: string;
}
export interface ProjectInfo {
    readonly id: ProjectId;
    readonly name: string;
    readonly folder: string;
}
export interface Log {
    debug(message: string, fields?: Readonly<Record<string, Json>>): void;
    info(message: string, fields?: Readonly<Record<string, Json>>): void;
    warn(message: string, fields?: Readonly<Record<string, Json>>): void;
    error(message: string, fields?: Readonly<Record<string, Json>>): void;
}
/**
 * How loud a notice is.
 * @open
 */
export type NoticeLevel = 'info' | 'warn' | 'error';
export interface NotifyOptions extends CallOptions {
    readonly level?: NoticeLevel;
    readonly project?: ProjectId;
    /** Only in this window. */
    readonly client?: ClientId;
}
/** For a call shown in one window: the cause's window by default. */
export interface ClientOptions extends CallOptions {
    readonly client?: ClientId;
}
export interface ProjectOptions extends CallOptions {
    /** An app-scoped plugin names the project; a project-scoped one is in its own. */
    readonly project?: ProjectId;
}
export interface Lifecycle {
    /**
     * Keeps the plugin running with no view open and no work pending (it stops after 60 s without a hold). The reason
     * is shown on the plugin's page. At most 8 at once. Dispose the hold to let it stop again.
     */
    hold(reason: string, options?: CallOptions): Promise<Registration>;
}
export interface Storage {
    /** The plugin's store across all projects. */
    readonly app: Store;
    /** A project's store; a project-scoped plugin's own project by default. */
    project(id?: ProjectId): Store;
}
/** Keys and JSON values: 1 MiB a value, 1,000 keys a store, 64 MiB a plugin. */
export interface Store {
    get(key: string, options?: CallOptions): Promise<StoreEntry | null>;
    /** `ifRevision`: write only if the stored revision is this one; `null`: only if the key does not exist. */
    set(key: string, value: Json, options?: StoreWriteOptions): Promise<StoreWritten>;
    /** `ifRevision`: delete only if the stored revision is this one. */
    delete(key: string, options?: StoreDeleteOptions): Promise<void>;
    /** Keys in order, a page at a time: pass `next` back as `after`. */
    list(options?: StoreListOptions): Promise<StoreKeys>;
    /** The keys under a prefix with their revisions (never values: `get` the ones you need), then each change. */
    watch(handler: (event: StoreEvent) => void, options?: StoreWatchOptions): Promise<Registration>;
}
export interface StoreEntry {
    readonly value: Json;
    readonly revision: Revision;
}
export interface StoreWritten {
    readonly revision: Revision;
}
export interface StoreWriteOptions extends CallOptions {
    readonly ifRevision?: Revision | null;
}
export interface StoreDeleteOptions extends CallOptions {
    readonly ifRevision?: Revision;
}
export interface StoreListOptions extends CallOptions {
    readonly prefix?: string;
    readonly after?: string;
    /** At most 1,000. */
    readonly limit?: number;
}
export interface StoreKeys {
    readonly keys: readonly StoreKey[];
    readonly next?: string;
}
export interface StoreKey {
    readonly key: string;
    readonly revision: Revision;
}
export interface StoreWatchOptions extends CallOptions {
    readonly prefix?: string;
}
/** First a snapshot, then one event a change. */
export type StoreEvent = StoreSnapshot | StoreChange;
export interface StoreSnapshot {
    readonly kind: 'snapshot';
    readonly keys: readonly StoreKey[];
}
export interface StoreChange {
    readonly kind: 'change';
    readonly key: string;
    /** The new revision; absent when the key was deleted. */
    readonly revision?: Revision;
}
/** Secrets kept by the daemon's secret store, per app or per project. A locked store answers `unavailable`, reason `locked`. */
export interface Secrets {
    get(key: string, options?: ProjectOptions): Promise<string | null>;
    set(key: string, value: string, options?: ProjectOptions): Promise<void>;
    delete(key: string, options?: ProjectOptions): Promise<void>;
}
/**
 * The type of a field in the manifest's `settings`: what its value is and how the settings page asks for it.
 * `folder`, `program`, `host` and `server` are grants: the person picks them, and the plugin gets that much reach.
 * A `server` is one address, also on the person's own network, asked through `net.server`.
 * `argv` is a list of strings; a `list` is a list of records, one key for each of its `of` fields; `secret` is read
 * with `settings.secret`, never in `get`.
 * @open
 */
export type SettingType = 'string' | 'integer' | 'number' | 'boolean' | 'choice' | 'secret' | 'folder' | 'program' | 'host' | 'server' | 'argv' | 'list';
/** The values the person set on the plugin's settings page, a project's own over the all-projects ones. */
export type SettingsValues = Readonly<Record<string, Json>>;
export interface Settings {
    /** Every field but secrets, merged for the project. */
    get(options?: ProjectOptions): Promise<SettingsValues>;
    /** A `secret` field's value, or `null` when it is not set. */
    secret(key: string, options?: ProjectOptions): Promise<string | null>;
    /** The merged values, then again on every change; also when a `secret` field was saved or cleared, which is not in them. */
    watch(handler: (values: SettingsValues) => void, options?: ProjectOptions): Promise<Registration>;
}
/**
 * An OAuth provider, passed on every call. Both URLs are `https`; the authorization host is in the manifest's
 * `oauth` list and both hosts in `net`.
 * @input
 */
export interface OAuthProvider {
    readonly authUrl: string;
    readonly tokenUrl: string;
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly scopes: readonly string[];
    /** Extra query parameters for the authorization page. */
    readonly params?: Readonly<Record<string, string>>;
}
/** A sign-in the daemon keeps: the refresh token stays with it; the plugin gets access tokens. */
export type OAuthGrant = string & {
    readonly __brand: 'OAuthGrant';
};
export interface OAuthToken {
    readonly grant: OAuthGrant;
    readonly accessToken: string;
    /** ISO 8601. */
    readonly expiresAt: string;
    readonly grantedScopes: readonly string[];
}
export interface AuthorizeOptions extends ProjectOptions {
    /** The window whose click started it; the cause's by default. */
    readonly client?: ClientId;
}
/**
 * Why a sign-in failed: the `reason` of the `AgentloftError` an OAuth call rejects with.
 * @open
 */
export type OAuthFailure = 'denied' | 'invalidGrant'
/** The provider does not know the client ID, or its secret is wrong. */
 | 'invalidClient' | 'timeout' | 'cancelled' | 'locked' | 'badResponse' | 'noClient' | 'notAllowed' | 'busy' | 'notFound'
/** The click handed on is over 2 s old, or was used already. */
 | 'noClick'
/** The window is on another computer: the sign-in ends on the one agentloft runs on. */
 | 'elsewhere';
/**
 * Sign-in runs in the daemon (PKCE, a one-shot loopback listener) and opens the provider's page in the person's
 * browser, on a click. Up to 5 min; the signal aborts it. A failure's `reason` is an `OAuthFailure`.
 */
export interface OAuth {
    authorize(provider: OAuthProvider, options?: AuthorizeOptions): Promise<OAuthToken>;
    refresh(grant: OAuthGrant, options?: CallOptions): Promise<OAuthToken>;
    /** Forgets the sign-in here; it does not revoke it at the provider. */
    forget(grant: OAuthGrant, options?: CallOptions): Promise<void>;
}
/**
 * Whether opening a view takes focus. `take` only in answer to a click; otherwise it is shown as `mark`.
 * @open
 */
export type ViewFocus = 'take' | 'mark' | 'none';
export interface ViewOpenOptions extends ProjectOptions {
    /** The view's id in the manifest. */
    readonly view: string;
    /** One of the hosts the manifest lists for it; never `file`, whose views core opens with the file. */
    readonly host: ViewHost;
    /**
     * The same key in the same project answers the open view instead of a second one. A view with `notes` needs one, of at
     * most 200 characters: its item's own, the same wherever the item is open, for the notes are kept by it.
     */
    readonly key?: string;
    /** Given to the person's windows, never to a guest's. */
    readonly params?: Json;
    readonly title?: string;
    readonly focus?: ViewFocus;
    /** The window to raise it in. */
    readonly client?: ClientId;
    /** For an overlay: its type and data (core's `file`, a service's type, or this plugin's `<id>/<name>`). */
    readonly overlay?: ViewOverlay;
    /** An overlay's size, in percent of the window. */
    readonly size?: number;
    /**
     * Where the view's notes go by default: its header's send button sends there. Needs `agents.send`; a view with `notes`
     * needs no right for a `newTab`, and takes no `typed`.
     */
    readonly sendTo?: SendTo;
}
/**
 * An overlay's type and data.
 * @input
 */
export interface ViewOverlay {
    readonly type: string;
    readonly data: Json;
}
export interface ViewListOptions extends ProjectOptions {
    readonly view?: string;
}
/** A request for the text a view's "Send to agent" sends; `id` is the send's, which its outcome names too. */
export interface SendTextRequest {
    readonly id: string;
    readonly placement: PlacementId;
    readonly from: From;
}
/**
 * A view's text for its "Send to agent", with one line to type after it.
 * @input
 */
export interface SendTextAnswer {
    readonly text: string;
    /**
     * One line typed after the text, before its Enter, so the agent reads it as the person's own words about the text;
     * the person sees it in the popover before Send. One line of at most 200 characters, with no control or Unicode
     * format character, no `@`, and not starting with a space, `/`, `!`, `#` or `&` (the popover's ask fails
     * otherwise); the agent's adapter may refuse more starts, which the send's outcome says.
     */
    readonly typed?: string;
}
/** A request for the text of the item a view with `notes` shows. */
export interface ItemTextRequest {
    /** The item's key, as the view was opened with it. */
    readonly key: string;
    readonly placement: PlacementId;
    readonly from: From;
}
/**
 * What became of a sent text.
 * @open
 */
export type SendOutcomeKind = 'delivered' | 'dropped' | 'refused';
/**
 * Why a send was refused at once: not an agent's tab (or one out of reach), a refused first character, a control
 * character, or a cap (length, queue, sends a minute).
 * @open
 */
export type SendRefusal = 'notAnAgent' | 'prefix' | 'control' | 'limited';
/**
 * Why a queued send was dropped: the tab closed or its program ended, the person cleared the queue, its sender took
 * it back, the agent's adapter was turned off, or the sending plugin was turned off or lost its right to send.
 * @open
 */
export type DropReason = 'closed' | 'cleared' | 'cancelled' | 'adapterOff' | 'senderGone';
/** What became of a sent text: told once, to the plugin that sent it (or whose view's "Send to agent" did). */
export interface SendOutcome {
    readonly id: string;
    /**
     * The agent's terminal. Absent only for a view's "Send to agent" that never went to an agent: dropped, `cancelled`,
     * when the person closed the popover, or its id was not used in time or was pushed out by newer ones.
     */
    readonly terminal?: TerminalId;
    readonly outcome: SendOutcomeKind;
    readonly reason?: SendRefusal | DropReason;
    /** The placement whose "Send to agent" sent it; absent for `ctx.agents.send`. */
    readonly placement?: PlacementId;
    /** That placement's view. */
    readonly view?: string;
}
export interface Views {
    /** Opens (or, with a `key`, finds) a view; rejects at once on a cap: 3 overlays open, 10 opened a minute. */
    open(options: ViewOpenOptions): Promise<ViewHandle>;
    list(options?: ViewListOptions): Promise<ViewHandle[]>;
    /**
     * Messages from the view's pages. What the handler returns answers a page's `request`; a thrown
     * `AgentloftError` rejects it. For a plain `post` the answer is dropped.
     */
    onMessage(view: string, handler: (message: Json, instance: ViewInstance) => Json | void | Promise<Json | void>): Registration;
    /** The view's instances (one a window), then the list again on every change. */
    watch(view: string, handler: (instances: readonly ViewInstance[]) => void, options?: CallOptions): Promise<Registration>;
    /**
     * The text a page's "Send to agent" sends, when the page gives none: a string, or the text with a line to type
     * after it.
     */
    onSendText(view: string, handler: (request: SendTextRequest) => string | SendTextAnswer | Promise<string | SendTextAnswer>): Registration;
    /**
     * The text of the item a view with `notes` in its manifest shows, as the person sends it to an agent: asked for each
     * time, for 10 s at most. It goes as other people's words, between two marks, with the person's notes after it; of
     * more than 40 KiB of UTF-8 only the beginning goes. The plugin hears neither the notes nor what became of the send.
     */
    onItemText(view: string, handler: (request: ItemTextRequest) => string | Promise<string>): Registration;
    /** What became of a text this view's "Send to agent" sent. */
    onSendOutcome(view: string, handler: (outcome: SendOutcome) => void): Registration;
}
/**
 * What an action button sits on.
 * @open
 */
export type ActionTarget = TerminalTarget | ViewTarget | OverlayTarget | ProjectTarget;
export interface TerminalTarget {
    readonly terminal: TerminalId;
}
export interface ViewTarget {
    readonly view: PlacementId;
}
export interface OverlayTarget {
    readonly overlay: TypedOverlay;
}
/** A typed overlay, with the data the daemon recorded (never what a page claims). */
export interface TypedOverlay {
    readonly type: string;
    readonly data: Json;
}
export interface ProjectTarget {
    readonly project: ProjectId;
}
/**
 * How a button looks, on every target or on one.
 * @input
 */
export interface ActionState {
    readonly hidden?: boolean;
    readonly disabled?: boolean;
    readonly pressed?: boolean;
    readonly busy?: boolean;
    readonly label?: string;
    readonly badge?: number | string | null;
}
/**
 * A change to a button.
 * @input
 */
export interface ActionUpdate extends ActionState {
    /** Only on this target; without one, on every target. */
    readonly target?: ActionTarget;
}
export interface Actions {
    /** A press of the button. The page never sees it. A press counts as the person's click. */
    on(action: string, handler: (target: ActionTarget, from: From) => void | Promise<void>): Registration;
    update(action: string, update: ActionUpdate, options?: ProjectOptions): Promise<void>;
    /** The targets the button shows on now, then again on every change (hide it per target, e.g. on a binary file). */
    watch(action: string, handler: (targets: readonly ActionTarget[]) => void, options?: CallOptions): Promise<Registration>;
}
/**
 * A program to run in a terminal.
 * @input
 */
export interface TerminalCommand {
    readonly argv: readonly string[];
}
/**
 * Where a new terminal goes: a tab of its own, a tab beside a terminal or in its group, or an overlay (its size in
 * percent of the window).
 * @open
 */
export type TerminalPlace = {
    readonly kind: 'tab';
} | {
    readonly kind: 'beside';
    readonly terminal: TerminalId;
} | {
    readonly kind: 'into';
    readonly terminal: TerminalId;
} | {
    readonly kind: 'overlay';
    readonly size?: number;
};
export interface TerminalOpenOptions extends ProjectOptions {
    /** A program, or the person's shell. What runs in it runs as the person. */
    readonly launch: TerminalCommand | 'shell';
    readonly cwd?: FilePlace;
    readonly title?: string;
    readonly place?: TerminalPlace;
    /** The same key in the same project answers the open terminal. */
    readonly key?: string;
    readonly focus?: ViewFocus;
}
/** A terminal's name and state; never its content. */
export interface TerminalInfo {
    readonly terminal: TerminalId;
    readonly project: ProjectId;
    readonly title: string;
    readonly running: boolean;
    /** This plugin opened it. */
    readonly mine: boolean;
}
export interface Terminals {
    /** Needs `terminals.open`. */
    open(options: TerminalOpenOptions): Promise<TerminalHandle>;
    /** Closes a terminal this plugin opened. */
    close(terminal: TerminalId, options?: CallOptions): Promise<void>;
    /** Needs `terminals.read`. */
    list(options?: ProjectOptions): Promise<TerminalInfo[]>;
    watch(handler: (terminals: readonly TerminalInfo[]) => void, options?: ProjectOptions): Promise<Registration>;
    /** Shows a terminal in one window, in answer to that window's click. Needs `terminals.read`. */
    reveal(terminal: TerminalId, options: RevealOptions): Promise<void>;
}
export interface SpawnOptions extends ProjectOptions {
    /** Inside a folder the plugin was granted; its data folder by default. */
    readonly cwd?: FilePlace;
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: 'pipe' | 'null';
}
export interface ExecOptions extends ProjectOptions {
    readonly cwd?: FilePlace;
    readonly env?: Readonly<Record<string, string>>;
    readonly input?: Uint8Array | string;
    /** Output past this is dropped and `truncated` set. */
    readonly maxOutputBytes?: number;
}
export interface ExecResult extends ChildStatus {
    readonly stdout: Uint8Array;
    readonly stderr: Uint8Array;
    readonly truncated: boolean;
}
/** Programs from the manifest's `run` list. A program runs outside every fence, as the person. */
export interface Processes {
    spawn(argv: readonly string[], options?: SpawnOptions): Promise<Child>;
    exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;
    /** Where a program name resolves, or `null`. */
    which(name: string, options?: CallOptions): Promise<string | null>;
}
/** One run of `aloft <name>`. */
export interface CommandCall {
    readonly argv: readonly string[];
    /** What `aloft --stdin <name>` read (at most 1 MiB, for a command the manifest marks `stdin`); null without it. */
    readonly stdin: Uint8Array | null;
    readonly cwd: string;
    readonly from: From;
    /** Aborted on Ctrl+C or the 30 s deadline. */
    readonly signal: AbortSignal;
}
/**
 * What `aloft <name>` prints and exits with.
 * @input
 */
export interface CommandResult {
    readonly stdout?: string | Uint8Array;
    readonly stderr?: string | Uint8Array;
    readonly code?: number;
    /**
     * Has `aloft` go on with the command the caller typed after `--` (`aloft <name> --env TOKEN=… -- gh pr list`), in the caller's own
     * place: its folder, its terminal's environment, its sandbox. Its exit code is then `aloft`'s, not `code`. You give values and choose
     * nothing: `env` may have only variables that are in the caller's arguments before `--` as `NAME=…`. For an agent or a shell alone.
     */
    readonly run?: CommandGoesOn;
}
/** @input */
export interface CommandGoesOn {
    /** At most 32. */
    readonly env: Readonly<Record<string, string>>;
    /**
     * Texts `aloft` replaces wherever the command prints them, as `[hidden by <name>]`: at most 128. Only as they are: one that the
     * command prints in another form is not recognised, so give the forms you know of too.
     */
    readonly hide?: readonly string[];
}
export interface Commands {
    /** Answers `aloft <name>` for a command the manifest declares. 4 at once; 1 MiB each way. */
    register(name: string, handler: (call: CommandCall) => CommandResult | Promise<CommandResult>): Registration;
}
export interface Timers {
    /**
     * Runs `handler` every `seconds` (60 or more), even when the plugin is not running: the daemon starts it. Call it
     * in `activate` each time; the same name replaces the last. At most 16. Refused in a guest's call (reason
     * `guestCause`): a guest's act cannot keep a timer.
     */
    every(name: string, seconds: number, handler: (name: string) => void | Promise<void>, options?: ProjectOptions): Promise<void>;
    cancel(name: string, options?: ProjectOptions): Promise<void>;
}
export interface Transfers {
    /**
     * Gives the person a file of the project to download, or a folder as a `.zip` (2 GB and 20,000 files at most, without
     * `.git` and links). From the handler of their click the download starts at once, one for one click; else the window
     * asks first. It resolves once the window is told, and the window says how the download goes. In the desktop app on
     * the daemon's own computer the file is already there: the window shows where, as `ctx.files.reveal`.
     */
    offer(path: string, options?: ShowFileOptions): Promise<void>;
}
export interface ProjectState {
    readonly id: ProjectId;
    readonly name: string;
    /** Only for a plugin acting for the person. */
    readonly folder?: string;
    /** Open in a window. */
    readonly open: boolean;
    /** Shown in one of the person's windows now. */
    readonly shown: boolean;
}
export interface Projects {
    list(options?: CallOptions): Promise<ProjectState[]>;
    watch(handler: (projects: readonly ProjectState[]) => void, options?: CallOptions): Promise<Registration>;
}
/** A granted folder: the project's, or one the person picked in a `folder` setting. */
export type FileRoot = 'project' | SettingRoot;
/**
 * A folder the person picked in a `folder` setting, by the setting's key.
 * @input
 */
export interface SettingRoot {
    readonly setting: string;
}
/**
 * A path under a granted folder.
 * @input
 */
export interface FilePlace {
    readonly root?: FileRoot;
    readonly path: string;
}
export interface FileOptions extends ProjectOptions {
    /** `project` by default. */
    readonly root?: FileRoot;
}
export interface ReadOptions extends FileOptions {
    /** At most 64 MiB. */
    readonly maxBytes?: number;
}
export interface WriteOptions extends FileOptions {
    /** Write only over this revision; `null`: only if the file does not exist. */
    readonly ifRevision?: Revision | null;
    /** Readable by the person only (0600). */
    readonly private?: boolean;
}
export interface ListOptions extends FileOptions {
    readonly after?: string;
    /** At most 1,000. */
    readonly limit?: number;
    /** Say of each entry whether git ignores it (`FileEntry.ignored`). */
    readonly ignored?: boolean;
}
export interface SearchOptions extends FileOptions {
    /** At most 200, which it is without one. */
    readonly limit?: number;
    /** Look in what git ignores too. `.git` is never looked in. */
    readonly ignored?: boolean;
}
export interface TrashOptions extends FileOptions, ClientOptions {
}
export interface ShowFileOptions extends ProjectOptions, ClientOptions {
}
/**
 * Where a file opens, if not where its opener or the person's choice says.
 * @open
 */
export type OpenPlace = 'tab' | 'overlay';
export interface OpenFileOptions extends ShowFileOptions {
    /** From 1. */
    readonly line?: number;
    readonly place?: OpenPlace;
    /** Its tab stays when the next file is looked at, as after a double click. */
    readonly keep?: boolean;
}
export interface FileRead {
    readonly bytes: Uint8Array;
    readonly revision: Revision;
}
export interface FileWritten {
    readonly revision: Revision;
}
/**
 * @open
 */
export type FileKind = 'file' | 'dir' | 'link' | 'other';
export interface FileEntry {
    readonly name: string;
    /** A link's is its target's. */
    readonly kind: FileKind;
    readonly size: number;
    /** ISO 8601. */
    readonly mtime: string;
    /** A link that stays inside the folder. */
    readonly link?: boolean;
    /** Git leaves it out; only in a list asked for it. A file git tracks all the same counts too. */
    readonly ignored?: boolean;
}
export interface FoundFile {
    /** Relative to the folder searched. */
    readonly path: string;
    /** `link`: links are named and not followed. */
    readonly kind: FileKind;
    readonly ignored?: boolean;
}
export interface FilesFound {
    /** The best ones first: the words in the name before the words in a folder's, then the shorter path. */
    readonly files: readonly FoundFile[];
    /** There are more than these, or the time was up before everything was looked at. */
    readonly more: boolean;
}
export interface FileStat {
    readonly kind: FileKind;
    readonly size: number;
    readonly mtime: string;
    readonly revision: Revision;
    readonly link?: boolean;
}
export interface FileList {
    readonly entries: readonly FileEntry[];
    readonly next?: string;
    /** Names that are not UTF-8, left out. */
    readonly skipped?: number;
}
/**
 * First the folder's entries, then one event a change; `gone` when the folder was removed or moved away, after which
 * the watch has ended. A snapshot may come again (the system dropped changes): it replaces what you had.
 * @open
 */
export type FileEvent = FileSnapshot | FileChange | FileGone;
export interface FileSnapshot {
    readonly kind: 'snapshot';
    readonly entries: readonly FileEntry[];
}
export interface FileGone {
    readonly kind: 'gone';
}
export interface FileChange {
    readonly kind: 'change';
    readonly name: string;
    /** Absent when it was removed. */
    readonly entry?: FileEntry;
}
/** A file your plugin keeps itself, as the person sees it while it is open. */
export interface OwnFile {
    /** With its ending: what the person chose for its kind opens it. */
    readonly name: string;
    /** Where it is, in your own words: the record or the message it belongs to. The bar says it after your plugin's name. */
    readonly within?: string;
    /** In bytes; at most 16 MiB opens. */
    readonly size: number;
    /** Any change to the content changes it. */
    readonly revision: string;
    /** The person may change it. Texts up to 512 KiB can be. */
    readonly write: boolean;
}
export interface OwnFilePart {
    readonly at: number;
    /** At most 512 KiB; give exactly these. */
    readonly length: number;
    /** The one `stat` gave. */
    readonly revision: string;
}
/**
 * What agentloft asks for the files your plugin keeps itself. Refuse with a reason: `notFound` for one that is gone, `stale`
 * for a revision that is no longer the file's, `noSpace` when a change cannot be kept. Your own words are not shown.
 */
export interface OwnFiles {
    stat(key: string): OwnFile | Promise<OwnFile>;
    read(key: string, part: OwnFilePart): Uint8Array | Promise<Uint8Array>;
    /**
     * The person changed it: keep these bytes in place of the ones at `revision`, and of no other. agentloft saves as the
     * person types, so this comes often. Without it, nothing is written.
     */
    write?(key: string, bytes: Uint8Array, over: {
        readonly revision: string;
    }): OwnFile | Promise<OwnFile>;
}
export interface OpenOwnOptions extends ProjectOptions, ClientOptions {
    readonly place?: OpenPlace;
    /** Its tab stays when the next file is looked at, as after a double click. */
    readonly keep?: boolean;
}
/**
 * Files in the project and in folders the person picked, read and written by the daemon. A link that leaves the
 * folder is refused; `.git/` and other tool folders are read-only unless the manifest declares them.
 */
export interface Files {
    read(path: string, options?: ReadOptions): Promise<FileRead>;
    write(path: string, data: Uint8Array | string, options?: WriteOptions): Promise<FileWritten>;
    list(path: string, options?: ListOptions): Promise<FileList>;
    /** `null` when nothing is there. */
    stat(path: string, options?: FileOptions): Promise<FileStat | null>;
    /** One folder's entries, then each change. At most 128 folders watched. */
    watch(path: string, handler: (event: FileEvent) => void, options?: FileOptions): Promise<Registration>;
    remove(path: string, options?: FileOptions): Promise<void>;
    /**
     * Also moves. Never over a file, and refused (`tabOpen`) when a tab has a file of the new name open. The tabs of what
     * moves go along, with what is typed in them.
     */
    rename(from: string, to: string, options?: FileOptions): Promise<void>;
    /** Makes a folder, and those above it that are missing. Refused (`exists`) when something has the name. */
    makeFolder(path: string, options?: FileOptions): Promise<void>;
    /**
     * Files whose path has every word, in any case; words are split at white space. At most 16 words and 1,024 bytes; more is
     * refused with `tooBig`. Give it a `signal` and abort it when the person types on: the search ends there. At most 2 at
     * once.
     */
    search(words: string, options?: SearchOptions): Promise<FilesFound>;
    /**
     * Moves a file or a folder to the Trash. Only for a click of the person's: agentloft asks them first, in its own dialog,
     * and the answer is `false` when they said no. One click is one question. It waits for them for up to
     * 5 min, longer than any message of a page may take: a handler that awaits it is cancelled, and the question goes. Start it
     * there without `await`, and go on in its `then`. Refused with `noTrash` where the disk has
     * none; nothing is ever deleted instead.
     */
    trash(path: string, options?: TrashOptions): Promise<boolean>;
    /**
     * Opens a file of the project in the window of the person's click, with what they chose for it: one file for one click,
     * and without a click the window asks them. It resolves when the window has been told; what came of it is the person's.
     * Your own view gets a file only when your right to the project's files covers it, and a command of the person's or the
     * system's app starts only with the right `terminals.open`; else the next opener takes it. Needs `files.open`, as do
     * `openWith`, `reveal` and `showTypes`.
     */
    open(path: string, options?: OpenFileOptions): Promise<void>;
    /** Shows agentloft's "Open with…" for a file of the project. */
    openWith(path: string, options?: ShowFileOptions): Promise<void>;
    /**
     * Shows a file or a folder of the project in the system's file manager. Refused (`noClient`) where the window is not the
     * desktop app on the daemon's own computer: a page knows by `view.reveal`.
     */
    reveal(path: string, options?: ShowFileOptions): Promise<void>;
    /** Shows Settings › Files, where the person chooses what opens which file. Only in answer to their click. */
    showTypes(options?: ClientOptions): Promise<void>;
    /**
     * Gives agentloft the files your plugin keeps itself, by keys of your own (1 to 100 letters, digits, `.`, `_` or `-`), so
     * that `openOwn` can open them. Once, when your plugin starts: a tab with such a file outlives a restart. Their content
     * passes through agentloft's memory: it is in no file, log or draft of agentloft's, and no agent, guest or command of the
     * person's gets it. The plugin that opens it does.
     */
    provideOwn(files: OwnFiles): Registration;
    /** Opens one of them, as `open` does a file of the project. Needs no right: it shows what is yours. */
    openOwn(key: string, options?: OpenOwnOptions): Promise<void>;
    /** Gives the person a copy of one, as a download: an ordinary file, which is no longer yours to protect. After a click, as `openOwn`. */
    saveOwn(key: string, options?: ShowFileOptions): Promise<void>;
    /** Says that one has other content now, or is gone, by another way than `write`: tabs that show it read it again. */
    ownChanged(key: string): Promise<void>;
    /** Reads a file outside the grants under core's one rule for that, read-only, 16 MiB. Needs `files.outside`. */
    readOutside(path: string, options?: ReadOutsideOptions): Promise<FileRead>;
}
export interface FetchOptions extends CallOptions {
    /** At most 16 MiB. */
    readonly maxBytes?: number;
}
export interface ReadOutsideOptions extends CallOptions {
    /** At most 16 MiB. */
    readonly maxBytes?: number;
}
export interface Fetched {
    readonly status: number;
    readonly type?: string;
    readonly bytes: Uint8Array;
}
/**
 * A request to the server in a `server` setting.
 * @input
 */
export interface ServerRequest {
    /** Under the saved address, without a leading slash: `chat/completions`. */
    readonly path: string;
    /** Sent as JSON with `POST`; without it the request is a `GET`. */
    readonly json?: Json;
    /** The key of a `secret` setting, sent as `Authorization: Bearer`; nothing is sent while it is not set. */
    readonly bearer?: string;
}
export interface ServerOptions extends FetchOptions {
    readonly project?: ProjectId;
}
/** The plugin reaches the hosts in its `net` list with `fetch` itself; any public host only through this. */
export interface Net {
    /** A GET by the daemon: public addresses only, no cookies, redirects checked again. Needs `net: ["public"]`. 30 s. */
    fetchPublic(url: string, options?: FetchOptions): Promise<Fetched>;
    /**
     * Asks the server whose address the person saved in the `server` setting `setting`, on their own network too; no
     * redirect is followed. Needs `net: ["$setting:<key>"]`. 2 minutes, 4 at once, 900 KiB sent. Refused with `notSet`
     * while no address is saved.
     */
    server(setting: string, request: ServerRequest, options?: ServerOptions): Promise<Fetched>;
}
export interface Links {
    /** Opens an `http` or `https` page in the person's browser, in answer to their click. 3 per 10 s. Needs `links.open`. */
    open(url: string, options?: ClientOptions): Promise<void>;
}
export interface BlobPutOptions extends CallOptions {
    /** A media type, e.g. `image/png`. */
    readonly type: string;
}
/** Bytes for pages and services: 64 MiB each, kept 1 h, 256 MiB in all. */
export interface Blobs {
    put(data: Uint8Array | Blob, options: BlobPutOptions): Promise<BlobRef>;
    get(ref: BlobRef, options?: CallOptions): Promise<Uint8Array>;
}
/**
 * Whether an agent can be started now.
 * @open
 */
export type AgentState = 'ready' | 'notInstalled' | 'notSignedIn' | 'notApproved' | 'failed' | 'checking';
/** One choice in a list: what is passed, and what is shown. */
export interface AgentChoice {
    readonly id: string;
    readonly label: string;
}
/** A model of an agent; its own efforts, when listed, win over the agent's. */
export interface AgentModel {
    readonly id: string;
    readonly label: string;
    readonly efforts?: readonly AgentChoice[];
}
/** An agent that can be started, as the + menu lists it. Every list starts with "Default" (id `default`). */
export interface AgentKind {
    readonly id: string;
    /** Its adapter plugin. */
    readonly plugin: PluginId;
    readonly label: string;
    /** One character. */
    readonly mark: string;
    readonly state: AgentState;
    readonly version?: string;
    readonly note?: string;
    /** When it was last checked, RFC 3339. */
    readonly checkedAt?: string;
    /** The first characters a text to it may not start with, beside `/ ! # &`. */
    readonly refuses: readonly string[];
    /** It has an isolated mode. */
    readonly isolated: boolean;
    /** It keeps its latest reply. */
    readonly replies: boolean;
    readonly models: readonly AgentModel[];
    readonly efforts: readonly AgentChoice[];
}
/**
 * What an agent is doing: one status for every window. Treat a value you do not know as `unknown`.
 * @open
 */
export type AgentStatus = 'starting' | 'busy' | 'waiting' | 'needsYou' | 'exited' | 'unknown';
/** A running agent: its tab, never its session or what it shows. */
export interface AgentInfo {
    readonly terminal: TerminalId;
    readonly project: ProjectId;
    readonly agent: string;
    readonly label: string;
    readonly mark: string;
    /**
     * The title the person gave the tab, kept current when they rename it. Absent when they gave none (never a title
     * the program or its adapter set) and for a guest's act.
     */
    readonly title?: string;
    /** The name its opener gave the agent (`open`'s `name`); absent when none was given and for a guest's act. */
    readonly name?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly status: AgentStatus;
    /** Texts waiting to be delivered. */
    readonly queued: number;
    readonly isolated: boolean;
}
export interface AgentOpenOptions extends ProjectOptions {
    /** An agent's `id` from `kinds()`. */
    readonly agent: string;
    /** From its `models`; absent or `default`: the agent's own. */
    readonly model?: string;
    readonly effort?: string;
    readonly place?: TerminalPlace;
    /**
     * The agent's name, shown with it: one line of plain text, at most 64 characters. It never replaces a title the
     * person gives the tab.
     */
    readonly name?: string;
    /** The folder it starts in, in the project's folder: relative to it or whole. Absent, the project's folder. */
    readonly cwd?: string;
    /** A named mode of its adapter, for the agent's whole life: `code` runs Claude Code in Code Mode. */
    readonly mode?: string;
}
/** A text on its way: its outcome comes once, when it is delivered, dropped or refused. */
export interface SendHandle {
    readonly id: string;
    readonly outcome: Promise<SendOutcome>;
    /** Takes it back while it waits: it is dropped, `cancelled`. */
    cancel(options?: CallOptions): Promise<void>;
}
/** An agent's latest reply. */
export interface LatestReply {
    readonly markdown: string;
    /** RFC 3339. */
    readonly at: string;
    readonly turnId: string;
}
/**
 * The coding agents. `kinds`, `list`, `watch` and `latestReply` need `agents.read`, `open` needs `agents.open`,
 * `send` needs `agents.send`. Never for a guest's cause: `open` and `send` are refused.
 */
export interface Agents {
    /** The agents that can be started. */
    kinds(options?: CallOptions): Promise<AgentKind[]>;
    /** The agents running in a project. */
    list(options?: ProjectOptions): Promise<AgentInfo[]>;
    /** The running agents, then the list again on every change. */
    watch(handler: (agents: readonly AgentInfo[]) => void, options?: ProjectOptions): Promise<Registration>;
    /** Starts an agent, as the person would from the + menu. */
    open(options: AgentOpenOptions): Promise<TerminalHandle>;
    /**
     * Sends text to an agent: delivered when it waits for input and the person's prompt line is empty, queued until
     * then. A refusal is an outcome too: `send` itself rejects only when the call fails. It never types a line after the
     * text: only a view's "Send to agent", which the person sees before Send, does (`SendTextAnswer.typed`).
     */
    send(terminal: TerminalId, text: string, options?: CallOptions): Promise<SendHandle>;
    /** The agent's latest reply, or `null` when it has none or its adapter keeps none. */
    latestReply(terminal: TerminalId, options?: CallOptions): Promise<LatestReply | null>;
    /**
     * What became of every text this plugin sent, its views' "Send to agent" included. Called once per send, also
     * after the backend stopped while the text waited: the outcome starts it again.
     */
    onSendOutcome(handler: (outcome: SendOutcome) => void): Registration;
}
/**
 * What `detect` answers: whether the program is there and signed in, and what it offers.
 * @input
 */
export interface Detected {
    readonly installed: boolean;
    readonly version?: string;
    /**
     * Whether the person is signed in to it. What a signed-out agent shows is theirs alone, so a guest sees its tab once the
     * answer for that very run says `true`, or has no `signedIn`: leave it out only when your agent has no sign-in, or shows
     * nothing private in it.
     */
    readonly signedIn?: boolean;
    readonly models: readonly AgentModel[];
    readonly efforts: readonly AgentChoice[];
    /** Named ways to run the agent that a plugin may ask for when it opens one (`code`, "Code Mode"). */
    readonly modes?: readonly AgentChoice[];
    /** Shown beside the agent: what to do when it is not ready. */
    readonly note?: string;
    /**
     * Installed but cannot be used, in your words, with what to do about it ("2.1 has no --plugin-dir: run claude
     * update"). The agent shows as failed with these words.
     */
    readonly unusable?: string;
}
/** What `launch` turns into a command line: the person's choice and what agentloft prepared. */
export interface LaunchInput {
    readonly project: ProjectId;
    /** The folder the agent runs in. */
    readonly folder: string;
    readonly terminal: TerminalId;
    readonly model?: string;
    readonly effort?: string;
    /** One of `detect`'s `modes`, on a resume too. Never with `isolated`. */
    readonly mode?: string;
    readonly isolated: boolean;
    /** The skill folder for this agent; absent when isolated or when no plugin on here has skills. */
    readonly skills?: string;
    /** The agent's home folder, when the manifest's `agent.home` asks for one. */
    readonly home?: string;
    /** The command line of `aloft hook`; the agent's hooks append the event's name. */
    readonly hook: readonly string[];
}
/** What `resume` turns into a command line: the session to resume (never a model or an effort). */
export interface ResumeInput extends LaunchInput {
    readonly sessionId: string;
}
/**
 * A text file for the agent's home. A copied name is merged into the copy (a `.toml` as TOML), a linked name is
 * refused, any other name is created.
 * @input
 */
export interface HomeFile {
    /** Relative, at most 3 parts, no `..`. */
    readonly name: string;
    readonly text: string;
}
/**
 * The command line that starts or resumes the agent. Its env reaches the agent's terminal only.
 * @input
 */
export interface AdapterLaunch {
    /** A program of the manifest's `run` list, then its arguments. */
    readonly argv: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    /** The session this run starts, when the adapter chooses it: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. */
    readonly sessionId?: string;
    readonly title?: string;
    readonly homeFiles?: readonly HomeFile[];
    /**
     * The agent runs no hook before its first prompt: until its first report, agentloft shows it waiting once its
     * terminal has bracketed paste on (its prompt is up), so a text sent at once goes in as that prompt.
     */
    readonly quietUntilPrompt?: boolean;
}
/** One hook of an agent this adapter started. */
export interface HookInput {
    readonly event: string;
    /** The agent's JSON for the hook; absent when there was none or it was too large (`cut`). */
    readonly payload?: Json;
    readonly cut?: boolean;
    readonly terminal: TerminalId;
    readonly sessionId?: string;
    readonly project: ProjectId;
}
/**
 * What a hook means. No text: nothing an adapter writes reaches the agent through a hook.
 * @input
 */
export interface HookAnswer {
    /** `starting`, `exited` and `unknown` are agentloft's own. */
    readonly status?: 'busy' | 'waiting' | 'needsYou';
    readonly sessionId?: string;
    readonly title?: string;
}
/** Which session's latest reply. */
export interface ReplyInput {
    readonly sessionId: string;
    readonly terminal: TerminalId;
}
/**
 * What an agent adapter does: `definePlugin({ agent: { ... } })` with the manifest's `contributes.agent`.
 * @input
 */
export interface AgentAdapter {
    /** Whether the program is installed and signed in, and its models and efforts. 10 s. */
    detect(): Detected | Promise<Detected>;
    /** The command line for a new session. 10 s. */
    launch(input: LaunchInput): AdapterLaunch | Promise<AdapterLaunch>;
    /** The command line that resumes a session. 10 s. */
    resume(input: ResumeInput): AdapterLaunch | Promise<AdapterLaunch>;
    /** What a hook means for the agent's status and session. 2 s; answer quickly. */
    onHook(input: HookInput): HookAnswer | Promise<HookAnswer>;
    /** Whether the agent's own config trusts a folder, read only. 2 s; an error reads as untrusted. */
    trusted(folder: string): boolean | Promise<boolean>;
    /** A session's latest reply, with the manifest's `replies`. 5 s. */
    latestReply?(input: ReplyInput): LatestReply | null | Promise<LatestReply | null>;
}
export interface RoomCreateOptions extends ProjectOptions {
    /** One line of plain text, at most 80 characters. */
    readonly title: string;
}
/** A room's member: an agent's tab. */
export interface RoomMember {
    readonly terminal: TerminalId;
    /** Its name in the room. */
    readonly name: string;
    /** It writes the shared documents, reads every member's, and hears when a member leaves. */
    readonly coordinator: boolean;
    /** Messages it has not read. */
    readonly unread: number;
}
export interface RoomInfo {
    readonly id: RoomId;
    readonly project: ProjectId;
    readonly title: string;
    /** Nobody is told of messages until the person resumes it. Only the person pauses and resumes. */
    readonly paused: boolean;
    /** It can still be read. */
    readonly ended: boolean;
    readonly members: readonly RoomMember[];
}
export interface RoomMemberOptions {
    /** Lowercase letters, digits and dashes, starting with a letter, at most 32; its own in the room. */
    readonly name: string;
    readonly coordinator?: boolean;
}
export interface RoomOpenOptions extends RoomMemberOptions, CallOptions {
    /** An agent's `id` from `ctx.agents.kinds()`. */
    readonly agent: string;
    readonly model?: string;
    readonly effort?: string;
    readonly place?: TerminalPlace;
    /** The folder it starts in, in the project's folder: relative to it or whole. Absent, the project's folder. */
    readonly cwd?: string;
    /** A named mode of its adapter, for the agent's whole life: `code` runs Claude Code in Code Mode. */
    readonly mode?: string;
}
export interface RoomRemoveOptions extends CallOptions {
    /**
     * Also close its tab. It stays when the person ever typed there or sent its agent a text, when an agent asked and it
     * is not a tab that agent reaches (one in a panel, for example), and when the close failed.
     */
    readonly close?: boolean;
}
/**
 * What `remove` did. `closed` is false when it was not asked for, or the tab stays for one of the reasons at `close`: it
 * is the person's to close.
 */
export interface RoomRemoved {
    readonly closed: boolean;
}
/** An invite: the agent that runs `command` in its own tab joins. It works once, for ten minutes. */
export interface RoomInvite {
    readonly invite: string;
    /** `aloft room join <invite>`. */
    readonly command: string;
}
/**
 * What became of a message for one member: `sent` (it is told), `held` (kept, but the room is paused or the person
 * turned its delivery off) or `full` (it has 100 unread already, and does not get this one).
 * @open
 */
export type RoomDelivery = 'sent' | 'held' | 'full';
export interface RoomSentTo {
    readonly name: string;
    readonly sent: RoomDelivery;
}
/**
 * Who a message is from or for.
 * @open
 */
export type RoomParty = {
    readonly kind: 'member';
    readonly name: string;
} | {
    readonly kind: 'all';
} | {
    readonly kind: 'plugin';
} | {
    readonly kind: 'system';
};
export interface RoomMessage {
    /** Its number in the room, from 1. */
    readonly seq: number;
    readonly from: RoomParty;
    readonly to: RoomParty;
    /** What an agent wrote: never the person's words. */
    readonly text: string;
    /** Milliseconds since 1970. */
    readonly at: number;
}
export interface RoomLogOptions extends CallOptions {
    /** Only messages numbered above this; absent, the latest ones. */
    readonly after?: number;
    /** Only messages numbered below this. */
    readonly before?: number;
}
export interface RoomLog {
    /** Oldest first, at most 100. */
    readonly messages: readonly RoomMessage[];
    /** There are more on the side asked for. */
    readonly more: boolean;
}
export interface RoomDocument {
    readonly path: string;
    readonly bytes: number;
}
/** A room's documents: UTF-8 text, 256 KiB each and 20 MiB a room. */
export interface RoomDocs {
    list(options?: CallOptions): Promise<RoomDocument[]>;
    get(path: string, options?: CallOptions): Promise<string>;
    /** Writes a document under `shared/`. A member's own area is that member's alone. */
    put(path: string, text: string, options?: CallOptions): Promise<void>;
}
/**
 * The plugin's own rooms; another plugin's are not there. Everything needs `rooms`, and `open` also needs
 * `agents.open`. Never for a guest's cause. A room ends when the plugin is turned off.
 */
export interface Rooms {
    /** Makes a room with nobody in it: at most 5 open ones a project. */
    create(options: RoomCreateOptions): Promise<RoomId>;
    /** The plugin's rooms, ended ones included. */
    list(options?: ProjectOptions): Promise<RoomInfo[]>;
    /** Starts an agent as a member of the room. */
    open(room: RoomId, options: RoomOpenOptions): Promise<TerminalHandle>;
    /** Takes out a member `open` started. One that joined by an invite is the person's to take out. */
    remove(room: RoomId, name: string, options?: RoomRemoveOptions): Promise<RoomRemoved>;
    /** An invite for an agent that runs already. A plugin never puts one in a room: the agent joins by itself. */
    invite(room: RoomId, options: RoomMemberOptions, call?: CallOptions): Promise<RoomInvite>;
    /** A message from the plugin to one member, by name, or to `all`. */
    send(room: RoomId, to: string, text: string, options?: CallOptions): Promise<RoomSentTo[]>;
    members(room: RoomId, options?: CallOptions): Promise<readonly RoomMember[]>;
    log(room: RoomId, options?: RoomLogOptions): Promise<RoomLog>;
    docs(room: RoomId): RoomDocs;
    end(room: RoomId, options?: CallOptions): Promise<void>;
    /** Deletes an ended room with its messages and documents. */
    delete(room: RoomId, options?: CallOptions): Promise<void>;
}

/**
 * Why the plugin is stopping.
 * @open
 */
export type StopReason = 'idle' | 'disabled' | 'update' | 'uninstall' | 'restart' | 'daemonStop';
/**
 * The answer of the "it works" check on the plugin's page.
 * @input
 */
export interface CheckResult {
    readonly ok: boolean;
    /** Shown beside the result; say what to fix when it fails. */
    readonly message: string;
}
/**
 * What a plugin's `main` default-exports, through `definePlugin`.
 * @input
 */
export interface PluginDefinition {
    /** Registers handlers and starts the plugin's work. Calls wait until it resolves (10 s). */
    activate(ctx: Ctx): void | Promise<void>;
    /** 5 s to finish; then the plugin's processes are ended. */
    deactivate?(reason: StopReason, signal: AbortSignal): void | Promise<void>;
    /** The "it works" check, 10 s. */
    check?(from: From): CheckResult | Promise<CheckResult>;
    /** A setup step's button, by the step's `id` in the manifest's `setup.steps`. Counts as the person's click. */
    setup?(stepId: string, from: From): void | Promise<void>;
    /** An agent adapter's side, with the manifest's `contributes.agent`. */
    readonly agent?: AgentAdapter;
}
/** Marks the plugin's default export. Returns what it is given. */
export declare function definePlugin<P extends PluginDefinition>(plugin: P): P;
