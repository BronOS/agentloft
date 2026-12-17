// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.
// Do not edit: change protocol/src and regenerate.

export const PROTOCOL_VERSION = 2;

/** WebSocket close code: this connection's access ended (a guest or device removed). Do not reconnect. */
export const CLOSE_ACCESS_REMOVED = 4403;
/** WebSocket close code: the daemon is exiting. Reconnect with backoff. */
export const CLOSE_DAEMON_EXITING = 1001;

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ProjectId = string;

export type TerminalId = number;

export type GuestId = string;

export type DeviceId = string;

export type InviteId = string;

export type Empty = Record<symbol, never>;

export type PingParams = Record<symbol, never>;

export type PingResult = { protocol: number, };

export type SystemFontsResult = { 
/**
 * Family names as CSS `font-family` takes them, sorted, each once.
 */
families: Array<string>, };

export type StateSyncParams = Record<symbol, never>;

export type StateSnapshot = { 
/**
 * This connection's event `seq` when the snapshot was taken: events at or below it are already in it.
 */
seq: number, me: PrincipalKind, projects: Array<ProjectInfo>, 
/**
 * Every visible tab, each project's in its order.
 */
tabs: Array<TabInfo>, 
/**
 * `null` for a caller who may not read settings.
 */
settings: Settings | null, 
/**
 * `null` for a caller who may not read access.
 */
access: AccessInfo | null, 
/**
 * The owner's recently opened folders, newest first, at most 10; `null` for a guest. No event carries it.
 */
recent: Array<string> | null, };

export type ProjectColor = "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "grey";

export type ProjectInfo = { id: ProjectId, name: string, color: ProjectColor, 
/**
 * Shown in the rail and the dropdown; a closed project's sessions keep running.
 */
open: boolean, 
/**
 * The folder on the daemon's machine; `null` for a guest, who never learns host paths.
 */
folder: string | null, };

export type ProjectAddParams = { 
/**
 * A folder on the daemon's machine; `~` is expanded by the daemon.
 */
folder: string, };

export type ProjectUpdateParams = { project: ProjectId, name?: string, color?: ProjectColor, open?: boolean, };

export type ProjectRemoveParams = { project: ProjectId, };

export type ProjectRemovedData = { project: ProjectId, };

export type Launch = { "kind": "shell" } | { "kind": "command", argv: Array<string>, };

export type TabKind = "shell" | "command";

export type TabState = { "kind": "running" } | { "kind": "exited", code: number | null, } | { "kind": "stopped" } | { "kind": "folderMissing" };

export type TabInfo = { terminal: TerminalId, project: ProjectId, 
/**
 * A person's title, else the program's latest title, else a default.
 */
title: string, kind: TabKind, 
/**
 * The command's program and arguments; `null` for a shell and for a guest.
 */
argv: Array<string> | null, 
/**
 * Counts the processes this tab has run; a new number means a new process.
 */
run: number, state: TabState, };

export type TabsChangedData = { project: ProjectId, 
/**
 * Every tab of the project the receiver may see, in order.
 */
tabs: Array<TabInfo>, };

export type TerminalOpenParams = { project: ProjectId, launch: Launch, 
/**
 * A person's title for the tab; without one the program's own title or a default is shown.
 */
title?: string, cols: number, rows: number, };

export type TerminalOpenResult = { terminal: TerminalId, };

export type TerminalCloseParams = { terminal: TerminalId, };

export type TerminalRestartParams = { terminal: TerminalId, };

export type TerminalRenameParams = { terminal: TerminalId, 
/**
 * The person's title; an empty one goes back to the program's title or the default.
 */
title: string, };

export type TerminalAttachParams = { terminal: TerminalId, 
/**
 * This client's viewport. Reporting it never takes the size.
 */
cols: number, rows: number, };

export type TerminalAttachResult = { 
/**
 * The terminal's current size.
 */
cols: number, rows: number, 
/**
 * The chunk number of the snapshot frame that follows this response; output frames continue from `chunk + 1`.
 */
chunk: number, 
/**
 * The connection that owns the size, or `null` when nobody does.
 */
owner: number | null, };

export type TerminalDetachParams = { terminal: TerminalId, };

export type TerminalViewportParams = { terminal: TerminalId, cols: number, rows: number, };

export type TerminalInputParams = { terminal: TerminalId, 
/**
 * The person's keys, as the terminal encodes them.
 */
data: string, };

export type TerminalFitParams = { terminal: TerminalId, };

export type TerminalFitResult = { cols: number, rows: number, };

export type TerminalSizeData = { terminal: TerminalId, cols: number, rows: number, 
/**
 * The connection that owns the size, or `null` when nobody does.
 */
owner: number | null, };

export type TerminalExitData = { terminal: TerminalId, 
/**
 * The exit code, or `null` when the process was killed by a signal or its status is unknown.
 */
code: number | null, };

export type ClientAppearanceParams = { termFg: string, termBg: string, cursor: string, };

export type Theme = "hearth" | "sage";

export type Scheme = "system" | "light" | "dark";

export type CloseOnExit = "always" | "success" | "never";

export type MenuScope = "all" | { "project": ProjectId };

export type MenuEntry = { 
/**
 * Stable within the list; `newTabDefault` names one.
 */
id: string, label: string, launch: Launch, scope: MenuScope, };

export type Settings = { theme: Theme, scheme: Scheme, termFont: string, 
/**
 * The terminal font size, in CSS pixels.
 */
termSize: number, cursorBlink: boolean, newTabMenu: Array<MenuEntry>, 
/**
 * The id of the entry New tab (⌘T) starts.
 */
newTabDefault: string, 
/**
 * Whether a tab the person opens takes the keyboard (tabs that others open never do).
 */
switchToOpened: boolean, 
/**
 * When a tab closes as its program exits; a tab not closed keeps its exited view with Run again. Tabs restored as
 * stopped after a daemon restart are not closed.
 */
closeOnExit: CloseOnExit, };

export type SettingChange = { "key": "theme", "value": Theme } | { "key": "scheme", "value": Scheme } | { "key": "termFont", "value": string } | { "key": "termSize", "value": number } | { "key": "cursorBlink", "value": boolean } | { "key": "newTabMenu", "value": Array<MenuEntry> } | { "key": "newTabDefault", "value": string } | { "key": "switchToOpened", "value": boolean } | { "key": "closeOnExit", "value": CloseOnExit };

export type ScopeKind = "all" | "only";

export type InviteExpiry = "hour" | "day" | "week";

export type DeviceInfo = { id: DeviceId, name: string, trusted: boolean, online: boolean, 
/**
 * RFC 3339; `null` when never seen.
 */
lastSeen: string | null, 
/**
 * When it was paired, RFC 3339, for the list to show as the browser counts days. The daemon always sends it.
 */
pairedAt?: string, };

export type GuestInfo = { id: GuestId, name: string, project: ProjectId, scope: ScopeKind, 
/**
 * The tabs a guest with scope `only` sees; empty for `all`.
 */
tabs: Array<TerminalId>, online: boolean, 
/**
 * RFC 3339: when the invite was redeemed.
 */
since: string, };

export type InviteInfo = { id: InviteId, project: ProjectId, name: string, scope: ScopeKind, tabs: Array<TerminalId>, 
/**
 * RFC 3339.
 */
expiresAt: string, };

export type AccessInfo = { devices: Array<DeviceInfo>, guests: Array<GuestInfo>, invites: Array<InviteInfo>, };

export type AccessInviteParams = { project: ProjectId, 
/**
 * Who the invite is for; shown in the guest list and the access log.
 */
name: string, scope: ScopeKind, 
/**
 * The tabs for scope `only`; must be empty for `all`.
 */
tabs: Array<TerminalId>, expires: InviteExpiry, };

export type AccessInviteResult = { invite: InviteId, 
/**
 * The one-time link, with the secret in its fragment. Shown once: the daemon keeps only a hash.
 */
link: string, 
/**
 * RFC 3339.
 */
expiresAt: string, };

export type AccessRevokeInviteParams = { invite: InviteId, };

export type AccessRemoveGuestParams = { guest: GuestId, };

export type AccessRemoveDeviceParams = { device: DeviceId, };

export type AccessPairLinkParams = Record<symbol, never>;

export type AccessPairLinkResult = { 
/**
 * The one-time sign-in link, with the secret in its fragment.
 */
link: string, 
/**
 * RFC 3339.
 */
expiresAt: string, };

export type RedeemKind = "pair" | "invite";

export type RedeemRequest = { kind: RedeemKind, secret: string, };

export type RedeemResponse = { credential: string, };

export type NodeId = string;

export type EntryId = string;

export type Axis = "row" | "column";

export type Split = { id: NodeId, 
/**
 * A person's name for it; without one the client joins its members' titles.
 */
name?: string, axis: Axis, children: Array<Item>, };

export type Group = { id: NodeId, 
/**
 * A person's name for it; without one the client shows its first member's title.
 */
name?: string, members: Array<Item>, };

export type Item = { "kind": "pane", terminal: TerminalId, } | { "kind": "split" } & Split;

export type Top = { "kind": "pane", terminal: TerminalId, } | { "kind": "split" } & Split | { "kind": "group" } & Group;

export type Docked = { terminal: TerminalId, entry?: EntryId, };

export type Opener = { "kind": "client", connection: number, } | { "kind": "shell" } | { "kind": "agent", terminal: TerminalId, };

export type Overlay = { terminal: TerminalId, entry?: EntryId, 
/**
 * Percent of the window's width and height, 40 to 100; without it the `overlaySize` setting applies.
 */
size?: number, opener: Opener, };

export type Layout = { 
/**
 * The tab row, in order.
 */
main: Array<Top>, 
/**
 * For plugin views (Step 3.3); no terminal docks here yet.
 */
left: Array<Docked>, right: Array<Docked>, bottom: Array<Docked>, 
/**
 * In the order they opened: the last one is on top, and the only one shown.
 */
overlays: Array<Overlay>, };

export type ProjectLayout = { project: ProjectId, 
/**
 * Counts the project's layout changes; an intent answers the `rev` that holds it. A guest's is always 0.
 */
rev: number, layout: Layout, 
/**
 * The terminals the daemon put in the bottom panel at its start because they had no place, so a client can say
 * so. A guest's is always empty.
 */
repaired: Array<TerminalId>, };

export type LayoutItem = { "kind": "terminal", terminal: TerminalId, } | { "kind": "node", node: NodeId, };

export type Side = "left" | "right" | "up" | "down";

export type Zone = "left" | "right" | "bottom";

export type MoveTo = { "kind": "tab", before?: LayoutItem, } | { "kind": "beside", pane: TerminalId, side: Side, } | { "kind": "into", target: LayoutItem, before?: LayoutItem, } | { "kind": "dock", where: Zone, before?: TerminalId, };

export type LayoutRefusal = { "kind": "gone" } | { "kind": "full", cap: number, } | { "kind": "nested" } | { "kind": "noHost" };

export type LayoutChangedData = { project: ProjectId, rev: number, layout: Layout, 
/**
 * Every terminal of the project the receiver may see.
 */
tabs: Array<TabInfo>, };

export type CoreIcon = "check" | "play" | "refresh" | "external" | "pen" | "search" | "trash" | "info";

export type Button = { 
/**
 * `[A-Za-z0-9._-]{1,40}`, unique in its frame.
 */
id: string, label: string, icon?: CoreIcon, pressed?: boolean, disabled?: boolean, };

export type FrameBy = { "kind": "person" } | { "kind": "shell" } | { "kind": "agent", terminal: TerminalId, };

export type Frame = { title?: string, 
/**
 * Live as long as the connection that set them.
 */
buttons: Array<Button>, by: FrameBy, };

export type FrameWhat = { "kind": "pressed", button: string, } | { "kind": "ended", code: number | null, };

export type FrameEventData = { terminal: TerminalId, what: FrameWhat, };

export type AgentId = string;

export type Choice = { id: string, label: string, };

export type AgentModel = { id: string, label: string, efforts: Array<Choice>, };

export type AgentInfo = { id: AgentId, label: string, efforts: Array<Choice>, models: Array<AgentModel>, };

export type EntryPlace = "tab" | "split" | "bottom" | "right" | "overlay";

export type Shortcut = { code: string, ctrl: boolean, alt: boolean, shift: boolean, meta: boolean, };

export type Preset = "cmd" | "ctrl" | "ctrlShift";

export type KeyPreset = { mac: Preset, other: Preset, };

export type WhenAppQuits = "keep" | "stop";

export type PrincipalKind = { "kind": "owner", device: DeviceId, trusted: boolean, } | { "kind": "guest", guest: GuestId, project: ProjectId, } | { "kind": "localShell" } | { "kind": "agent", terminal: TerminalId, };

export type ErrorCode = "notHello" | "unauthenticated" | "protocolMismatch" | "badMessage" | "unknownMethod" | "badParams" | "refused" | "limited" | "failed";

export type WireError = { code: ErrorCode, message: string, 
/**
 * Only with `limited`: milliseconds until the call may succeed.
 */
retryMs?: number, };

export type ClientMessage = { "type": "hello", token: string, protocol: number, } | { "type": "request", id: number, method: string, params: JsonValue, };

export type ServerMessage = { "type": "welcome", protocol: number, principal: PrincipalKind, 
/**
 * This connection's id, minted by the daemon, so a client can tell whether it owns a terminal's size.
 */
connection: number, 
/**
 * The web client build this daemon serves (a digest of its files); empty when it serves none. A page whose
 * own build differs, on connect or reconnect, offers a reload: the daemon was updated under it.
 */
client: string, } | { "type": "response", id: number, result: JsonValue, } | { "type": "error", id: number | null, error: WireError, } | { "type": "event", topic: string, seq: number, data: JsonValue, };

export type Methods = {
  /** Liveness check; answers the daemon's protocol version. Requires `connected`. */
  "system.ping": { params: PingParams; result: PingResult };
  /** The monospace font families installed on the daemon's machine, for the terminal font list. The owner's. Requires `settings.read`. */
  "system.fonts": { params: Empty; result: SystemFontsResult };
  /** Everything the caller may see, plus this connection's event seq at that moment. Requires `connected`. */
  "state.sync": { params: StateSyncParams; result: StateSnapshot };
  /** Add a folder as a project; a folder already added is answered with its project, opened. Requires `project.manage`. */
  "project.add": { params: ProjectAddParams; result: ProjectInfo };
  /** Rename a project, change its colour, or open or close it (its sessions keep running). Requires `project.edit`. */
  "project.update": { params: ProjectUpdateParams; result: ProjectInfo };
  /** Remove a project: its guests are ended, its terminals killed and its records deleted; the folder stays. Requires `project.manage`. */
  "project.remove": { params: ProjectRemoveParams; result: Empty };
  /** Open a terminal in a new tab of a project; the caller is not attached by it. Requires `terminal.manage`. */
  "terminal.open": { params: TerminalOpenParams; result: TerminalOpenResult };
  /** Close a terminal and its tab: its process group is killed. Requires `terminal.manage`. */
  "terminal.close": { params: TerminalCloseParams; result: Empty };
  /** "Run again": start an exited or stopped terminal's program again in the same tab. Requires `terminal.manage`. */
  "terminal.restart": { params: TerminalRestartParams; result: TabInfo };
  /** Give a tab a person's title. Requires `terminal.manage`. */
  "terminal.rename": { params: TerminalRenameParams; result: TabInfo };
  /** Watch a terminal: a snapshot frame, then its output frames and events. Attaching again resyncs. Requires `terminal.read`. */
  "terminal.attach": { params: TerminalAttachParams; result: TerminalAttachResult };
  /** Stop watching a terminal. Requires `terminal.read`. */
  "terminal.detach": { params: TerminalDetachParams; result: Empty };
  /** Report this client's viewport; resizes the terminal only if this connection owns the size. Requires `terminal.read`. */
  "terminal.viewport": { params: TerminalViewportParams; result: Empty };
  /** A person's keys: written to the terminal; this connection takes the size. Requires `terminal.write`. */
  "terminal.input": { params: TerminalInputParams; result: Empty };
  /** "Fit to this screen": this connection takes the size; the terminal takes its viewport. Requires `terminal.write`. */
  "terminal.fit": { params: TerminalFitParams; result: TerminalFitResult };
  /** Report this client's terminal colours, on connect and whenever they change. Requires `connected`. */
  "client.appearance": { params: ClientAppearanceParams; result: Empty };
  /** Change one setting; answers every setting. Requires `settings.edit`. */
  "settings.set": { params: SettingChange; result: Settings };
  /** Invite a guest who can watch one project's tabs: a one-time link that expires. Requires `access.invite`. */
  "access.invite": { params: AccessInviteParams; result: AccessInviteResult };
  /** Revoke an invite not yet used; guests it already made stay. Requires `access.narrow`. */
  "access.revokeInvite": { params: AccessRevokeInviteParams; result: Empty };
  /** Remove a guest: its windows are closed at once and its link stops working. Requires `access.narrow`. */
  "access.removeGuest": { params: AccessRemoveGuestParams; result: Empty };
  /** Remove a paired device: its windows are closed at once. This Mac cannot be removed. Requires `access.narrow`. */
  "access.removeDevice": { params: AccessRemoveDeviceParams; result: Empty };
  /** A one-time link that signs a browser on this machine in as the owner (`aloft open`). Requires `access.widen`. */
  "access.pairLink": { params: AccessPairLinkParams; result: AccessPairLinkResult };
};

export type Events = {
  /** A project was added or changed. Requires `project.read`. */
  "project.changed": ProjectInfo;
  /** A project was removed. Requires `project.manage`. */
  "project.removed": ProjectRemovedData;
  /** A project's tab list changed: a tab opened, closed or moved. Requires `project.read`. */
  "tabs.changed": TabsChangedData;
  /** A tab's title, state or run changed. Requires `terminal.read`. */
  "terminal.changed": TabInfo;
  /** A terminal's size or size owner changed; in order with its output frames. Requires `terminal.read`. */
  "terminal.size": TerminalSizeData;
  /** A terminal's program exited. Requires `terminal.read`. */
  "terminal.exit": TerminalExitData;
  /** A setting changed; carries every setting. Requires `settings.read`. */
  "settings.changed": Settings;
  /** Devices, guests or invites changed, or one came online or went offline. Requires `access.read`. */
  "access.changed": AccessInfo;
};
