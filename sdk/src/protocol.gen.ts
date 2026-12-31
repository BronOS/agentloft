// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.
// Do not edit: change protocol/src and regenerate.

export const PROTOCOL_VERSION = 4;

/** The most bytes of one piece of an upload, the most files of one, and the most dropped on a terminal. */
export const UPLOAD_PIECE_MAX = 4194304;
export const UPLOAD_FILES_MAX = 2000;
export const DROP_FILES_MAX = 100;

/** The line typed after an item of a view with `notes`: with the person's notes, and without. No other goes. */
export const ITEM_NOTES_LINE = "These are my notes on it. Please go through each one.";
export const ITEM_LINE = "Read it and wait for my question.";

/** WebSocket close code: this connection's access ended (a guest or device removed). Do not reconnect. */
export const CLOSE_ACCESS_REMOVED = 4403;
/** WebSocket close code: the daemon is exiting. Reconnect with backoff. */
export const CLOSE_DAEMON_EXITING = 1001;
/** WebSocket close code: the daemon stopped on request. Say so; retry quietly, never with a reconnect banner. */
export const CLOSE_DAEMON_STOPPED = 4410;

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ProjectId = string;

export type TerminalId = number;

export type GuestId = string;

export type DeviceId = string;

export type InviteId = string;

export type Empty = Record<symbol, never>;

export type NetworkSettings = { 
/**
 * An IP address of this computer: `127.0.0.1` is this computer only, `0.0.0.0` all of its addresses. One it does
 * not have now is waited for. `localhost` is always served besides.
 */
listen: string, port: number, 
/**
 * The callers let in, comma separated: addresses and ranges (`10.0.0.0/8`). Empty lets in any. This computer
 * always is.
 */
allow: string, 
/**
 * What links start with, and the name let in: `https://example.com`. Empty is none.
 */
publicUrl: string, };

export type NetworkField = "listen" | "port" | "allow" | "publicUrl";

export type NetworkProblem = { field: NetworkField, message: string, };

export type NetworkState = { "kind": "listening" } | { "kind": "waiting" } | { "kind": "failed", why: string, };

export type NetworkAddress = { ip: string, 
/**
 * The network interface's name.
 */
name: string, };

export type NetworkInfo = { 
/**
 * Names this installation, the same for its life: how the desktop app knows that a server is still the one it signed
 * in to.
 */
installId: string, 
/**
 * This computer's name.
 */
computer: string, settings: NetworkSettings, state: NetworkState, 
/**
 * This computer's addresses now, loopback left out.
 */
addresses: Array<NetworkAddress>, 
/**
 * What links for others start with.
 */
links: string, 
/**
 * The port comes from the daemon's command line, so it cannot be changed here.
 */
portFixed: boolean, 
/**
 * When somebody last came from elsewhere since the daemon started, RFC 3339.
 */
lastElsewhere?: string, };

export type NetworkCheckParams = { settings: NetworkSettings, };

export type NetworkCheckResult = { 
/**
 * Empty when the settings can be saved.
 */
problems: Array<NetworkProblem>, 
/**
 * The settings as they would be kept; as sent when there are problems.
 */
settings: NetworkSettings, 
/**
 * The command that makes this change in a terminal on the daemon's computer; `null` when nothing changes or there
 * are problems.
 */
command: string | null, };

export type NetworkSetParams = { settings: NetworkSettings, 
/**
 * From a desktop window signed in by a ticket: the one-time approval for exactly these settings (`access.approve`).
 */
approval?: string, };

export type NetworkTestKind = "works" | "renamed" | "noUpgrade" | "anotherServer" | "certificate" | "unreachable";

export type NetworkTestResult = { kind: NetworkTestKind, 
/**
 * What happened, for the person.
 */
message: string, };

export type PingParams = Record<symbol, never>;

export type PingResult = { protocol: number, };

export type SystemFontsResult = { 
/**
 * Family names as CSS `font-family` takes them, sorted, each once.
 */
families: Array<string>, };

export type FoldersListParams = { 
/**
 * The path as the person types it: a full path, or one that starts with `~/` (`~` alone is the home folder).
 * What follows its last `/` is the start of a folder's name, matched without regard to case. Only folders are
 * listed (no files; a link to a folder by its own name), and a dot-folder only when that start begins with `.`.
 * A missing or unreadable folder, a path that is neither full nor `~/`, or one over 4096 bytes answers an empty
 * list. A huge folder is read only so far, `more` then set.
 */
path: string, };

export type FoldersListResult = { 
/**
 * The matching folders, each as the path field's next value: the typed path up to its last `/`, then the
 * folder's name (`~/Pro` gives `~/Projects`). Sorted without regard to case, at most 50.
 */
folders: Array<string>, 
/**
 * More folders matched than `folders` holds.
 */
more: boolean, };

export type StateSyncParams = Record<symbol, never>;

export type StateSnapshot = { 
/**
 * This connection's event `seq` when the snapshot was taken: events at or below it are already in it.
 */
seq: number, me: PrincipalKind, projects: Array<ProjectInfo>, 
/**
 * Every visible terminal, each project's in its layout's order.
 */
tabs: Array<TabInfo>, 
/**
 * Each visible project's layout.
 */
layouts: Array<ProjectLayout>, 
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
recent: Array<string> | null, 
/**
 * The installed plugins; `null` for a caller who may not read them.
 */
plugins: Array<PluginInfo> | null, 
/**
 * The view placements the caller may see (never their params).
 */
views: Array<ViewInfo>, 
/**
 * The Browser's pages; a guest's without address, title or state.
 */
pages: Array<PageInfo>, 
/**
 * The projects' rooms, ended ones included; none for a guest.
 */
rooms: Array<RoomInfo>, 
/**
 * The open files; a guest's say only that one is open.
 */
files: Array<FileInfo>, 
/**
 * Plugins' actions; `null` for a caller who gets none.
 */
actions: Array<ActionInfo> | null, };

export type ProjectColor = "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "grey";

export type ProjectInfo = { id: ProjectId, name: string, color: ProjectColor, 
/**
 * Shown in the rail and the dropdown; a closed project's sessions keep running.
 */
open: boolean, 
/**
 * The folder on the daemon's machine; `null` for a guest, who never learns host paths.
 */
folder: string | null, 
/**
 * This project's own value for the `askBeforeClose` setting; absent, the setting's. Absent for a guest.
 */
askBeforeClose?: AskBeforeClose, };

export type ProjectAddParams = { 
/**
 * A folder on the daemon's machine; `~` is expanded by the daemon.
 */
folder: string, };

export type ProjectUpdateParams = { project: ProjectId, name?: string, color?: ProjectColor, open?: boolean, 
/**
 * Sets this project's own value for the `askBeforeClose` setting; `global` drops it.
 */
askBeforeClose?: ProjectAskBeforeClose, };

export type ProjectRemoveParams = { project: ProjectId, };

export type ProjectRemovedData = { project: ProjectId, };

export type Launch = { "kind": "shell" } | { "kind": "command", argv: Array<string>, } | { "kind": "line", line: string, } | { "kind": "agent", agent: AgentId, model?: string, effort?: string, };

export type TabKind = "shell" | "command" | "agent";

export type TabState = { "kind": "running" } | { "kind": "exited", code: number | null, closed: boolean, } | { "kind": "stopped" } | { "kind": "resuming" } | { "kind": "folderMissing" };

export type TabFile = { 
/**
 * As in `FileInfo`.
 */
path: string, 
/**
 * As in `FileInfo`.
 */
agentOpens?: number, 
/**
 * As in `FileInfo`.
 */
typedIn?: TerminalId, };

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
run: number, state: TabState, 
/**
 * The header its opener set (title and buttons); absent when nobody set one, and for a guest.
 */
frame?: Frame, 
/**
 * The agent it runs and its status, when it was opened as one (`Launch::Agent`).
 */
agent?: TabAgent, 
/**
 * The file it was opened for, when it runs the person's command for one; never for a guest.
 */
file?: TabFile, 
/**
 * The agent whose installer runs or ran in it (`agents.install`); never for a guest, who sees nothing of the tab.
 */
install?: AgentId, 
/**
 * Its agent started signed out, so this run shows a sign-in: no guest sees the tab until it runs again.
 */
signIn?: boolean, };

export type TerminalOpenParams = { project: ProjectId, launch: Launch, 
/**
 * A person's title for the tab; without one the program's own title or a default is shown.
 */
title?: string, cols: number, rows: number, 
/**
 * Where it opens; absent, a tab of its own, last. An anchor that is not in the project's layout gives that too.
 */
place?: MoveTo, };

export type TerminalOpenResult = { terminal: TerminalId, };

export type TerminalOpenEntryParams = { project: ProjectId, 
/**
 * The New tab menu entry: what it runs and where it opens.
 */
entry: EntryId, 
/**
 * The pane a split entry opens beside; one not in the project's layout gives a tab of its own, last.
 */
anchor?: TerminalId, cols: number, rows: number, };

export type TerminalOpenEntryResult = { terminal: TerminalId, 
/**
 * True when a panel or overlay entry was already running: that one is answered (and an overlay raised).
 */
existing: boolean, };

export type TerminalCloseParams = { terminal: TerminalId, };

export type TerminalForegroundParams = { terminal: TerminalId, };

export type TerminalForegroundResult = { 
/**
 * Whether something the tab's program started is in front: a shell is not at its prompt.
 */
running: boolean, 
/**
 * Its name, when the system tells it.
 */
program?: string, };

export type TerminalPathsParams = { terminal: TerminalId, 
/**
 * What may be paths in the text under the person's pointer, at most [`PATHS_MAX`]: absolute, from the home folder
 * (`~/`), or relative to the folder of the program in front or, where nothing is there, to the project.
 */
paths: Array<string>, };

export type TerminalPathsResult = { 
/**
 * For each, in order: the file it names, as `files.open` takes it. `null` where there is none, for a folder, and
 * for a file that `files.open` would refuse for where it is.
 */
files: Array<string | null>, };

export type TerminalRestartParams = { terminal: TerminalId, 
/**
 * An agent's tab: start a new session rather than resume the one it had. Ignored for other tabs.
 */
fresh?: boolean, };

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

export type TerminalDropParams = { terminal: TerminalId, files: Array<UploadFile>, };

export type TerminalTypeDropParams = { terminal: TerminalId, 
/**
 * The one `terminal.drop` began, by this connection.
 */
upload: number, 
/**
 * The person pressed "Paste the path". Without it the paths are typed only if nobody has typed there since the drop
 * and, for an agent, only while it waits at an empty prompt.
 */
clicked?: boolean, };

export type TerminalTypeDropResult = { 
/**
 * False: nothing was typed, and the person is to be asked.
 */
typed: boolean, };

export type TerminalFitParams = { terminal: TerminalId, 
/**
 * Only while nobody has the size; else nothing changes, and the answer is the size it has.
 */
ifUnowned?: boolean, };

export type TerminalFitResult = { cols: number, rows: number, };

export type TerminalSizeData = { terminal: TerminalId, cols: number, rows: number, 
/**
 * The connection that owns the size, or `null` when nobody does.
 */
owner: number | null, };

export type ClientAppearanceParams = { termFg: string, termBg: string, cursor: string, };

export type Theme = "hearth" | "sage";

export type Scheme = "system" | "light" | "dark";

export type CloseOnExit = "always" | "success" | "never";

export type AskBeforeClose = "never" | "whenRunning" | "always";

export type CloseButton = "left" | "right";

export type ProjectAskBeforeClose = "global" | "never" | "whenRunning" | "always";

export type MenuScope = "all" | { "project": ProjectId };

export type MenuEntry = { 
/**
 * Stable within the list; `newTabDefault` names one.
 */
id: string, label: string, launch: Launch, scope: MenuScope, 
/**
 * Where it opens; an entry stored before this existed opens as a tab.
 */
place: EntryPlace, 
/**
 * An overlay's size, percent of the window (40 to 100); absent, the `overlaySize` setting.
 */
size?: number, 
/**
 * Its own key, at most one entry per chord.
 */
shortcut?: Shortcut, };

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
closeOnExit: CloseOnExit, 
/**
 * When closing one tab asks first; a project may have its own value (`ProjectInfo.askBeforeClose`).
 */
askBeforeClose: AskBeforeClose, 
/**
 * Which side the ✕ sits on: on every tab, and in the header of every frame (an overlay's, a split's pane, a
 * panel's, a view's).
 */
closeButton: CloseButton, 
/**
 * An overlay's size when it names none: 100, 90, 80, 70 or 60 percent of the window.
 */
overlaySize: number, 
/**
 * Where a page opens when its opener names no place.
 */
browserPlace: PagePlace, 
/**
 * What a new, empty page shows: an address, or empty for none.
 */
browserHome: string, 
/**
 * Where an agent opened into a room goes when its opener names no place.
 */
roomMemberPlace: RoomMemberPlace, 
/**
 * A room pauses after telling its agents of messages this many times with no input from the person; null: never.
 */
roomPauseAfter: number | null, 
/**
 * The keyboard preset of each kind of device.
 */
keyPreset: KeyPreset, 
/**
 * What an explicit Quit of the desktop app does with the daemon.
 */
whenAppQuits: WhenAppQuits, 
/**
 * The plugin index's address: a public git repository whose `index.json` lists plugins one can add.
 */
pluginIndex: string, 
/**
 * The person's own keys for plugins' palette actions.
 */
pluginKeys: Array<PluginKey>, 
/**
 * The agents whose offer in the New tab menu the person dismissed, by agent id.
 */
newTabDismissed: Array<string>, };

export type SettingChange = { "key": "newTabMenu", "value": Array<MenuEntry> } | { "key": "newTabDefault", "value": string } | { "key": "switchToOpened", "value": boolean } | { "key": "closeOnExit", "value": CloseOnExit } | { "key": "askBeforeClose", "value": AskBeforeClose } | { "key": "browserPlace", "value": PagePlace } | { "key": "browserHome", "value": string } | { "key": "roomMemberPlace", "value": RoomMemberPlace } | { "key": "roomPauseAfter", "value": number | null } | { "key": "whenAppQuits", "value": WhenAppQuits } | { "key": "pluginIndex", "value": string } | { "key": "newTabDismissed", "value": Array<string> };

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
pairedAt?: string, 
/**
 * Let in from elsewhere, or by a link made for another client, and not yet seen by the owner's other clients:
 * each of their windows says so, until `access.deviceSeen`.
 */
announced: boolean, };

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
tabs: Array<TerminalId>, expires: InviteExpiry, 
/**
 * From a desktop window signed in by a ticket: the one-time approval the app's own connection got after the person
 * allowed it (`access.approve`). Ignored elsewhere.
 */
approval?: string, };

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

export type AccessPairLinkParams = { 
/**
 * For another client (a browser or an app somewhere else): the link starts as links for others do and is good for
 * 10 minutes. Without it, for a browser on this computer: `http://localhost`, 2 minutes.
 */
client?: boolean, 
/**
 * From a desktop window signed in by a ticket: the one-time approval for `pair` (`access.approve`).
 */
approval?: string, };

export type AccessPairLinkResult = { 
/**
 * The one-time sign-in link, with the secret in its fragment.
 */
link: string, 
/**
 * The link as a QR code, for another client: a string per row, `1` a dark square. No quiet zone.
 */
qr?: Array<string>, 
/**
 * RFC 3339.
 */
expiresAt: string, };

export type AccessWindowTicketResult = { ticket: string, 
/**
 * RFC 3339.
 */
expiresAt: string, };

export type Approve = { "kind": "pair" } | { "kind": "invite", project: ProjectId, scope: ScopeKind, tabs: Array<TerminalId>, expires: InviteExpiry, } | { "kind": "install", stage: StageId, manifestHash: string, oldData?: OldDataChoice, enableIn?: ProjectId, 
/**
 * `false`: it takes over no kind of file. Absent, the dialog said which ones it does.
 */
openTypes?: boolean, } | { "kind": "settingsGrant", plugin: PluginId, project?: ProjectId, key: string, value: JsonValue, } | { "kind": "folder", project: ProjectId, folder: string, change: boolean, } | { "kind": "network", was: NetworkSettings, settings: NetworkSettings, } | { "kind": "visibility", plugin: PluginId, project: ProjectId, };

export type AccessApproveParams = { what: Approve, };

export type AccessApproveResult = { 
/**
 * Spent by one `access.pairLink` or `access.invite` for exactly what was allowed.
 */
approval: string, 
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

export type Item = { "kind": "pane", terminal: TerminalId, } | { "kind": "view", placement: PlacementId, } | { "kind": "page", page: PageId, } | { "kind": "room", room: RoomId, } | { "kind": "file", file: FileId, } | { "kind": "split" } & Split;

export type Top = { "kind": "pane", terminal: TerminalId, } | { "kind": "view", placement: PlacementId, } | { "kind": "page", page: PageId, } | { "kind": "room", room: RoomId, } | { "kind": "file", file: FileId, } | { "kind": "split" } & Split | { "kind": "group" } & Group;

export type Docked = { terminal: TerminalId, entry?: EntryId, } | { placement: PlacementId, } | { page: PageId, } | { room: RoomId, } | { file: FileId, };

export type Opener = { "kind": "client", connection: number, } | { "kind": "shell" } | { "kind": "agent", terminal: TerminalId, } | { "kind": "plugin", plugin: PluginId, };

export type Overlay = { 
/**
 * Percent of the window's width and height, 40 to 100; without it the `overlaySize` setting applies.
 */
size?: number, opener: Opener, } & ({ terminal: TerminalId, entry?: EntryId, } | { placement: PlacementId, } | { page: PageId, } | { room: RoomId, } | { file: FileId, });

export type Layout = { 
/**
 * The tab row, in order.
 */
main: Array<Top>, 
/**
 * The left, right and bottom panels: a tab each, in order.
 */
left: Array<Docked>, right: Array<Docked>, bottom: Array<Docked>, 
/**
 * In the order they opened: the last one is on top, and the only one shown.
 */
overlays: Array<Overlay>, 
/**
 * Plugin views in the window's small slots, in order.
 */
slots: Array<PlacementId>, };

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

export type LayoutItem = { "kind": "terminal", terminal: TerminalId, } | { "kind": "view", placement: PlacementId, } | { "kind": "page", page: PageId, } | { "kind": "room", room: RoomId, } | { "kind": "file", file: FileId, } | { "kind": "node", node: NodeId, };

export type Side = "left" | "right" | "up" | "down";

export type Zone = "left" | "right" | "bottom";

export type MoveTo = { "kind": "tab", before?: LayoutItem, } | { "kind": "beside", pane: Leaf, side: Side, } | { "kind": "into", target: LayoutItem, before?: LayoutItem, } | { "kind": "dock", where: Zone, before?: Leaf, };

export type LayoutRefusal = { "kind": "gone" } | { "kind": "full", cap: number, } | { "kind": "nested" } | { "kind": "noHost" };

export type LayoutChangedData = { project: ProjectId, rev: number, layout: Layout, 
/**
 * Every terminal of the project the receiver may see.
 */
tabs: Array<TabInfo>, };

export type LayoutMoveParams = { project: ProjectId, item: LayoutItem, to: MoveTo, };

export type LayoutRenameParams = { project: ProjectId, node: NodeId, 
/**
 * The person's name for the split or group; an empty one clears it.
 */
name: string, };

export type LayoutDissolveParams = { project: ProjectId, node: NodeId, };

export type LayoutResult = { rev: number, };

export type OverlayOpenParams = { project: ProjectId, launch: Launch, 
/**
 * The frame's title.
 */
title?: string, 
/**
 * Percent of the window, 40 to 100; absent, the `overlaySize` setting.
 */
size?: number, 
/**
 * The frame's buttons; their presses come to this connection as `frame.event`.
 */
buttons?: Array<Button>, 
/**
 * The terminal's size; absent (a command line has no screen), the first owner window that attaches sizes it.
 */
cols?: number, rows?: number, };

export type OverlayOpenResult = { terminal: TerminalId, };

export type OverlayCloseParams = { terminal: TerminalId, };

export type FrameSetParams = { terminal: TerminalId, 
/**
 * The frame's title; absent leaves it, an empty one clears it.
 */
title?: string, 
/**
 * The frame's buttons, all of them; absent leaves them. Their presses come to this connection.
 */
buttons?: Array<Button>, };

export type FramePressParams = { terminal: TerminalId, button: string, };

export type AgentsListResult = { agents: Array<AgentInfo>, 
/**
 * The person answered "Not now" to the question which agents they want on this computer. An install takes it back.
 */
notNow?: boolean, };

export type CoreIcon = "check" | "play" | "refresh" | "external" | "pen" | "search" | "trash" | "info" | "bubble" | "files" | "filePlus" | "folderPlus" | "eye" | "list" | "gear" | "spark" | "term" | "mail";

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

export type PagePlace = "panel" | "tab" | "overlay";

export type RoomMemberPlace = "group" | "split" | "tab";

export type PageState = { "kind": "waiting" } | { "kind": "loaded" } | { "kind": "asksFolder", folder: string, } | { "kind": "failed", reason: string, };

export type PageInfo = { id: PageId, project: ProjectId, 
/**
 * A URL, or a file's path: relative to the project when it is in it, else absolute. Empty: nothing opened yet.
 */
address: string, title: string, state: PageState, 
/**
 * The agent's terminal that opened it.
 */
openedBy?: TerminalId, 
/**
 * Counts the opens and reloads asked for: a window loads the page again when it grows.
 */
loads: number, };

export type PageLoad = { "kind": "blank" } | { "kind": "url", url: string, 
/**
 * The site refuses to be shown inside another page: only a `<webview>` can.
 */
refusesFraming: boolean, } | { "kind": "askFolder", folder: string, } | { "kind": "refused", reason: string, } | { "kind": "notFromElsewhere" };

export type BrowserOpenParams = { project: ProjectId, 
/**
 * A URL, `localhost:5173`, or a file's path (relative to `cwd`, else to the project). Empty: a blank page.
 */
address: string, 
/**
 * The folder a relative path starts from.
 */
cwd?: string, 
/**
 * Absent: where the page already is, or the `browserPlace` setting for a new one.
 */
place?: PagePlace, 
/**
 * A new page, even when this agent has one open.
 */
new?: boolean, };

export type PageResult = { page: PageInfo, };

export type PageParams = { page: PageId, };

export type BrowserGoParams = { page: PageId, 
/**
 * As in `browser.open`, relative to the project.
 */
address: string, };

export type BrowserLoadResult = { load: PageLoad, 
/**
 * The page's `loads` this answers.
 */
loads: number, };

export type BrowserReportParams = { page: PageId, 
/**
 * The `loads` it is about; an older one is ignored.
 */
loads: number, 
/**
 * The page's title, when the window can read it.
 */
title?: string, 
/**
 * The URL the page moved to by itself, when the window can read it.
 */
url?: string, 
/**
 * Why it did not load; absent, it did.
 */
failed?: string, };

export type BrowserPlaceParams = { page: PageId, place: PagePlace, };

export type BrowserProjectParams = { project: ProjectId, };

export type BrowserListResult = { 
/**
 * In the order they opened.
 */
pages: Array<PageInfo>, };

export type AllowedFolder = { 
/**
 * Absolute, with no link in it.
 */
folder: string, 
/**
 * Files there may be changed too, not only shown.
 */
change: boolean, };

export type FoldersAllowedParams = { project: ProjectId, };

export type FoldersAllowedResult = { folders: Array<AllowedFolder>, };

export type FoldersAllowParams = { project: ProjectId, 
/**
 * The folder that was asked about: `browser.load`'s, a [`FileInfo::asks`](super::FileInfo::asks) or a
 * [`FilesReadResult::show_only`](super::FilesReadResult::show_only).
 */
folder: string, 
/**
 * Also for changing files, which is asked in its own words. Without it a folder allowed for changing stays so.
 */
change?: boolean, 
/**
 * From `access.approve`: what a desktop window sends after the system's dialog.
 */
approval?: string, };

export type FoldersForgetParams = { project: ProjectId, folder: string, };

export type PageChangedData = { page: PageInfo, };

export type PageClosedData = { project: ProjectId, page: PageId, };

export type RoomPause = "person" | "limit" | "restart";

export type RoomWait = "told" | "off";

export type RoomMember = { terminal: TerminalId, name: string, coordinator: boolean, 
/**
 * Messages it has not read.
 */
unread: number, 
/**
 * "Deliver automatically".
 */
auto: boolean, 
/**
 * Its tab was opened for the room, not brought in by an invite: ending the room may close it too.
 */
opened: boolean, wait?: RoomWait, };

export type RoomInfo = { id: RoomId, project: ProjectId, title: string, 
/**
 * The plugin that made it.
 */
plugin: PluginId, paused?: RoomPause, ended: boolean, 
/**
 * In the order they joined.
 */
members: Array<RoomMember>, 
/**
 * The number of its latest message: a window fetches those after the last it has.
 */
last: number, 
/**
 * Grows with each change to its documents.
 */
docs: number, };

export type RoomParty = { "kind": "member", name: string, } | { "kind": "all" } | { "kind": "plugin" } | { "kind": "system" };

export type RoomMessage = { 
/**
 * Its number in the room, from 1.
 */
seq: number, from: RoomParty, to: RoomParty, text: string, 
/**
 * Milliseconds since 1970.
 */
at: number, };

export type RoomDoc = { path: string, bytes: number, };

export type RoomParams = { room: RoomId, };

export type RoomMessagesParams = { room: RoomId, 
/**
 * Only messages numbered above this. Absent: the latest ones.
 */
after?: number, 
/**
 * Only messages numbered below this, for scrolling back.
 */
before?: number, };

export type RoomMessagesResult = { 
/**
 * Oldest first, at most 100.
 */
messages: Array<RoomMessage>, 
/**
 * There are more on the side asked for.
 */
more: boolean, };

export type RoomDocsResult = { docs: Array<RoomDoc>, };

export type RoomDocParams = { room: RoomId, path: string, };

export type RoomDocResult = { text: string, };

export type RoomMemberParams = { room: RoomId, terminal: TerminalId, };

export type RoomEndParams = { room: RoomId, 
/**
 * Members whose tabs the caller closes next: they are not told that it ended.
 */
closing?: Array<TerminalId>, };

export type RoomAutoParams = { room: RoomId, terminal: TerminalId, on: boolean, };

export type RoomShowParams = { room: RoomId, 
/**
 * Absent: where it is, or the right panel.
 */
place?: PagePlace, };

export type RoomStatusMember = { name: string, coordinator: boolean, unread: number, };

export type RoomStatusResult = { title: string, you: string, paused: boolean, members: Array<RoomStatusMember>, };

export type RoomJoinParams = { invite: string, };

export type RoomSendParams = { 
/**
 * A member's name, or `all`.
 */
to: string, text: string, };

export type RoomSent = "sent" | "held" | "full";

export type RoomSentTo = { name: string, sent: RoomSent, };

export type RoomSendResult = { to: Array<RoomSentTo>, };

export type RoomReadResult = { 
/**
 * The messages, fenced, as `aloft room read` prints them. Empty: none wait.
 */
text: string, 
/**
 * The room they are of, to confirm with: a number means nothing in another room.
 */
room: RoomId, 
/**
 * The numbers to confirm once printed.
 */
seqs: Array<number>, 
/**
 * How many more wait after these.
 */
left: number, };

export type RoomConfirmParams = { room: RoomId, seqs: Array<number>, };

export type RoomGetParams = { path: string, };

export type RoomPutParams = { path: string, text: string, 
/**
 * Add to the end of the document instead of replacing it.
 */
append?: boolean, };

export type RoomChangedData = { room: RoomInfo, };

export type RoomDeletedData = { project: ProjectId, room: RoomId, };

export type FilePlace = "tab" | "overlay";

export type FileOpener = { "kind": "card" } | { "kind": "plugin", plugin: PluginId, opener: string, } | { "kind": "command", argv: Array<string>, } | { "kind": "system" };

export type FileInfo = { id: FileId, project: ProjectId, 
/**
 * Relative to the project when the file is in it, else absolute. One a plugin keeps itself has an address instead
 * ([`PLUGIN_FILE`]).
 */
path: string, opener: FileOpener, 
/**
 * The line it was opened at, from 1.
 */
line?: number, 
/**
 * The project's one preview: the next file looked at takes its place.
 */
preview: boolean, 
/**
 * The terminal it was opened from, mostly an agent's.
 */
openedBy?: TerminalId, 
/**
 * Grows each time it is opened from a terminal, also one the person has open: what a window marks as new. From 0 again after
 * the daemon restarts.
 */
agentOpens?: number, 
/**
 * The shell the person typed the last of those opens in, themselves: the window where they still type there brings
 * the file in front; any other marks it as new. Absent when an agent did it.
 */
typedIn?: TerminalId, 
/**
 * Grows each time the pane shows another file or opener. What was meant for an earlier one is refused.
 */
generation: number, 
/**
 * Grows each time the file is opened again in this pane, by anybody: `files.close` names what it closes by it. From 0
 * again after the daemon restarts.
 */
opens?: number, 
/**
 * The file is outside the project, and the person has not said yet whether it may show files from this folder
 * (`folders.allow`). Until then nothing of it is read.
 */
asks?: string, };

export type FilesOpenParams = { project: ProjectId, 
/**
 * Relative to the project, or absolute. One outside it opens too, and its pane asks the person about its folder
 * first ([`FileInfo::asks`]); a folder that holds far too much is refused, as in the Browser.
 */
path: string, 
/**
 * From 1.
 */
line?: number, 
/**
 * For a file not open yet; absent, what its opener says, else a tab. The person's alone: an agent that sends it is refused.
 */
place?: FilePlace, 
/**
 * It stays when the next file is looked at. Without it the file is the project's preview; an agent's always stays.
 */
keep?: boolean, 
/**
 * In a pane, whatever command or app has such files: the window has text of the person's for it. A window's alone.
 */
pane?: boolean, 
/**
 * The plugin the person clicked in ([`crate::Effect::OpenFile`]): what it may not have, it does not get this way.
 */
by?: PluginId, };

export type FileResult = { file: FileInfo, };

export type FilesOpened = { "kind": "file", file: FileInfo, } | { "kind": "terminal", terminal: TerminalId, path: string, } | { "kind": "system", path: string, };

export type FileAt = { file: FileId, generation: number, } | { project: ProjectId, path: string, };

export type FileForm = "text" | "bytes";

export type FilesReadParams = { file: FileId, 
/**
 * The pane's generation this is for. One that shows another file by now is refused (`changed`).
 */
generation: number, 
/**
 * Absent: only what the file is, no bytes.
 */
form?: FileForm, };

export type FilesViewParams = { file: FileId, 
/**
 * As in `files.read`: the view is this generation's, and goes with it.
 */
generation: number, };

export type LineEnds = "lf" | "crlf" | "mixed";

export type FileText = { 
/**
 * Whether it is UTF-8. Text in another encoding is shown as well as it can be, and never changed.
 */
utf8: boolean, lineEnds: LineEnds, 
/**
 * It begins with UTF-8's byte order mark, which is in the bytes too.
 */
bom: boolean, };

export type FileReadOnly = "notText" | "notUtf8" | "tooBig" | "hardLinks" | "noWrite" | "runs";

export type FileBytes = { 
/**
 * For one `GET /d/<token>`, within 60 s, while this connection lives. Never shown, never kept.
 */
token: string, 
/**
 * How many bytes come.
 */
length: number, 
/**
 * The file goes on after them.
 */
cut: boolean, };

export type FilesReadResult = { 
/**
 * In bytes; a double, so a file above 4 GiB fits.
 */
size: number, 
/**
 * Any change to the file changes it. For text that can be edited it covers the bytes themselves, so it also tells
 * two writes within one tick of the disk's clock apart.
 */
revision: string, 
/**
 * Absent: not text.
 */
text?: FileText, 
/**
 * Absent: it can be edited.
 */
readOnly?: FileReadOnly, 
/**
 * The folder outside the project it is in, which the person allowed for showing only: a save is refused
 * (`showOnly`) until they allow changes there as well.
 */
showOnly?: string, 
/**
 * The bytes of this very revision, when a `form` was asked for. Once the file no longer has them, the answer to
 * their request is empty or breaks off.
 */
bytes?: FileBytes, };

export type FilesSaveParams = { file: FileId, 
/**
 * As in `files.read`: text typed into one file never lands in the next.
 */
generation: number, 
/**
 * The `revision` the new text is based on: the one of `files.read`, of the last save's answer, or, when the person
 * chose their own text in a conflict, of the version they were shown. Any other file there is refused (`stale`).
 * Absent: there is no such file any more, and it is made again, with the mode it last had where that is known; one
 * that is there after all is `stale` too.
 */
revision?: string, };

export type FilesSaveResult = { 
/**
 * For one `PUT /u/<token>` with the whole text as its body, within 60 s, while this connection lives. Never shown,
 * never kept.
 */
token: string, 
/**
 * The most bytes the body may have.
 */
max: number, 
/**
 * Names this save in `files.changed`, whose event may come before the answer to the request.
 */
save: number, };

export type FilesBesideParams = { file: FileId, 
/**
 * As in `files.read`.
 */
generation: number, 
/**
 * At most [`BESIDE_MAX`], each from the folder of the pane's file, or from the project's with a `/` in front.
 */
paths: Array<string>, };

export type FilesBesideResult = { 
/**
 * For each, in order: whether a file is there that the project may show. A folder is none, and what lies where the
 * person allowed nothing is not told apart from what is not there.
 */
there: Array<boolean>, };

export type FilesPictureParams = { file: FileId, 
/**
 * As in `files.read`.
 */
generation: number, 
/**
 * As one of [`FilesBesideParams::paths`].
 */
path: string, };

export type FilePictureType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/svg+xml";

export type FilesPictureResult = { 
/**
 * As [`FileBytes::token`].
 */
token: string, 
/**
 * How many bytes come.
 */
length: number, type: FilePictureType, };

export type FilesFollowParams = { file: FileId, 
/**
 * As in `files.read`.
 */
generation: number, 
/**
 * As one of [`FilesBesideParams::paths`].
 */
path: string, 
/**
 * From 1.
 */
line?: number, 
/**
 * A file not open yet goes beside this one, in a tab that stays. Where no split can be (this one is an overlay or
 * in a panel, the split is full, a terminal opens the file) it is a tab like any other.
 */
split?: boolean, };

export type FilesFollowed = { "kind": "opened", opened: FilesOpened, } | { "kind": "missing", makes?: string, };

export type FilesMakeParams = { file: FileId, 
/**
 * As in `files.read`.
 */
generation: number, 
/**
 * As one of [`FilesBesideParams::paths`].
 */
path: string, 
/**
 * The path the person said yes to, as [`FilesFollowed::Missing`] gave it. When `path` leads elsewhere by now (a
 * link on the way was changed), nothing is made: `stale`.
 */
makes: string, };

export type FilesMakeResult = { 
/**
 * Its path in the project.
 */
path: string, };

export type FilesAddPictureParams = { file: FileId, 
/**
 * As in `files.read`.
 */
generation: number, 
/**
 * What it would like to be called. Its ending is that of the picture it is, and a name that is taken gets a
 * number.
 */
name: string, 
/**
 * In bytes, 20 MiB at most.
 */
size: number, };

export type FilesAddPictureResult = { 
/**
 * For one `PUT /u/<token>` with all its bytes, as [`FilesSaveResult::token`]; the answer is [`PictureAdded`].
 */
token: string, };

export type PictureAdded = { 
/**
 * From the folder of the open file, as it links to it: `images/a.png`.
 */
path: string, };

export type FileSaved = { 
/**
 * The file's now: what the next save is based on.
 */
revision: string, 
/**
 * In bytes, with the line ends and the byte order mark the file has.
 */
size: number, };

export type FilesViewResult = { placement: PlacementId, };

export type FilesOpenersParams = { file: FileId, generation: number, } | { project: ProjectId, path: string, };

export type OfferedOpener = { opener: FileOpener, title: string, 
/**
 * The plugin it is of; absent for agentloft's own.
 */
plugin?: string, 
/**
 * What a choice of it from now on is for: an ending (`.svg`) of the file, or its whole name, whose every file it
 * shows. Absent when there is none to choose for.
 */
kind?: string, };

export type FilesOpenersResult = { 
/**
 * Those that name its kind first, then those for every text file, the person's commands, and the system's app where
 * there is one.
 */
openers: Array<OfferedOpener>, 
/**
 * What opens it when nobody chooses: `card` when nothing here does.
 */
now: FileOpener, 
/**
 * As [`OfferedOpener::kind`], for a command that is not in the list yet.
 */
kind?: string, };

export type FilesOpenWithParams = { 
/**
 * One that `files.openers` offers, or a command.
 */
opener: FileOpener, 
/**
 * `tab` leaves a file that is in a tab, a split or a panel where it is.
 */
place: FilePlace, 
/**
 * From now on every file of its kind opens so, in every project where the opener is on.
 */
always?: boolean, } & ({ file: FileId, generation: number, } | { project: ProjectId, path: string, });

export type NamedOpener = { opener: FileOpener, title: string, };

export type FileTypeBy = "person" | "install" | "update";

export type FileType = { 
/**
 * An ending (`.d.ts`), a file's whole name, or `*`: every file no other rule is for.
 */
kind: string, 
/**
 * Absent: nothing opens it now but core's card.
 */
now?: NamedOpener, place: FilePlace, 
/**
 * Whose rule that is; absent when it is the one for every other file, or for every text file.
 */
by?: FileTypeBy, 
/**
 * The person's choice for the kind, also while it cannot be used and `now` is the next one.
 */
choice?: NamedOpener, 
/**
 * What opens it once the rule in force is gone, a choice first of all.
 */
below?: NamedOpener, 
/**
 * What can be chosen for it: what names the kind, then what opens every text file. Commands and the system's app
 * open any kind, and are not listed.
 */
openers: Array<NamedOpener>, };

export type FileTypes = { 
/**
 * What opens every file no type is for.
 */
others: FileType, 
/**
 * By name.
 */
types: Array<FileType>, 
/**
 * Whether this window can open a file with the system's app.
 */
system: boolean, };

export type FileChoice = { opener: FileOpener, place: FilePlace, };

export type FilesSetTypeParams = { 
/**
 * As in [`FileType`].
 */
kind: string, 
/**
 * The person's choice for it from now on, in place of the one before. Absent: they have none any more.
 */
choice?: FileChoice, };

export type FilesLocateParams = { project: ProjectId, 
/**
 * As in `files.open`.
 */
path: string, 
/**
 * To show where it is: a folder will do.
 */
folder?: boolean, };

export type FilesLocateResult = { 
/**
 * Where the file really is, with no link in it.
 */
path: string, 
/**
 * The file itself says which app opens it (macOS keeps that beside its bytes): not the app its kind has.
 */
ownApp: boolean, };

export type FilesDownloadParams = { project: ProjectId, 
/**
 * A file or a folder: relative to the project, or a whole path in a folder the person allowed there.
 */
path: string, };

export type FilesDownloadResult = { 
/**
 * What `files.download.progress` calls it.
 */
download: number, 
/**
 * For `GET /d/<token>`: once, within a minute, for as long as this connection lives.
 */
token: string, 
/**
 * What it is saved as, if the person does not say otherwise.
 */
name: string, 
/**
 * The file or folder itself, as a pane that shows it names it: another path than the one asked for when that leads
 * there by a link.
 */
path: string, };

export type FilesCancelDownloadParams = { download: number, };

export type UploadFile = { 
/**
 * Its name, after the folders it comes in (`docs/a.md`), whatever the sender's computer allows in one.
 */
path: string, 
/**
 * In bytes, 2 GB at most: a file of 4 GB and more, which has no number here, is as big as the biggest one, and is
 * refused in words like any that is too big.
 */
size: number, };

export type FilesUploadParams = { project: ProjectId, 
/**
 * The folder they go into, relative to the project; empty for the project's own.
 */
folder: string, files: Array<UploadFile>, 
/**
 * The view whose page asks for it: its plugin needs the right to write in the project.
 */
view?: PlacementId, };

export type TakenName = { 
/**
 * The files that what the person says of it is for, by their places in the list, from 0: the one of that name, or all
 * that come in the folder. Never told by the path: that one is cleaned.
 */
files: Array<number>, 
/**
 * The file's own path, or that of a folder it comes in, as it would be on the disk: a sign that is not seen is `_`.
 */
path: string, 
/**
 * It is a folder of the upload: a file or a link has its name there.
 */
folder: boolean, 
/**
 * What is there can be replaced: a file by a file.
 */
replace: boolean, };

export type RefusedFile = { 
/**
 * Its place in the list, from 0.
 */
file: number, 
/**
 * For a person to read.
 */
why: string, };

export type UploadBegun = { 
/**
 * Its number, for the calls after this.
 */
upload: number, taken: Array<TakenName>, refused: Array<RefusedFile>, };

export type FilesUploadFileParams = { upload: number, 
/**
 * Its place in the list, from 0.
 */
file: number, 
/**
 * The person said Replace of the file that has its name. Otherwise a taken name gives the new file another one
 * (`a (2).md`).
 */
replace?: boolean, };

export type FilesUploadFileResult = { 
/**
 * For `PUT /u/<token>`, once for each piece of the file, 60 s apart at most, for as long as this connection lives.
 */
token: string, };

export type UploadPiece = { 
/**
 * The bytes the daemon has: where the next piece begins.
 */
received: number, 
/**
 * The file is in its place, under this path: relative to the project, or whole for a file dropped on a terminal.
 */
path?: string, };

export type FilesEndUploadParams = { upload: number, 
/**
 * Of files dropped on a terminal: nobody will be told where they are, so those that are up go too. Without it they
 * stay when all of them are up. Of an upload into a project the files in their places always stay.
 */
discard?: boolean, };

export type PlacedFile = { 
/**
 * Its place in the list, from 0.
 */
file: number, 
/**
 * As in [`UploadPiece`].
 */
path: string, };

export type FilesEndUploadResult = { 
/**
 * What stays, also a file whose last piece was on its way while it ended. Empty for an upload that ended before.
 */
files: Array<PlacedFile>, };

export type FilesCopyParams = { project: ProjectId, 
/**
 * The folder they go into, relative to the project; empty for the project's own.
 */
folder: string, 
/**
 * Where the dropped files and folders are, whole: the app's own answer for each, never a page's.
 */
paths: Array<string>, 
/**
 * The view they were dropped on: its plugin needs the right to write in the project.
 */
view?: PlacementId, };

export type CopyBegun = { 
/**
 * Its number, as an upload's.
 */
upload: number, 
/**
 * Its files, each with the folders it comes in; the numbers below and later are their places here, from 0.
 */
files: Array<string>, 
/**
 * Their sizes, in bytes.
 */
sizes: Array<number>, taken: Array<TakenName>, refused: Array<RefusedFile>, 
/**
 * What it is without: links, pipes and devices in the folders, and what cannot be read there.
 */
leftOut: number, };

export type FilesStartCopyParams = { 
/**
 * The one `files.copy` began, by this connection.
 */
upload: number, 
/**
 * The files the person skips.
 */
skip: Array<number>, 
/**
 * Those that take the place of the file of their name. Any other whose name is taken gets another one.
 */
replace: Array<number>, };

export type CopyData = { upload: number, 
/**
 * Bytes copied so far, and of all of them.
 */
sent: number, total: number, 
/**
 * It is over, and `failed` and `error` say how.
 */
done: boolean, 
/**
 * The files that were not copied, with why.
 */
failed: Array<RefusedFile>, 
/**
 * What ended all of it before its end.
 */
error?: string, };

export type DownloadState = "running" | "done" | "cancelled" | "failed";

export type DownloadData = { download: number, state: DownloadState, 
/**
 * Bytes of the files sent so far, and of all of them: a folder's as they are on the disk, not in the .zip.
 */
sent: number, total: number, 
/**
 * What a folder's .zip is without, so far: links, and what could not be read.
 */
leftOut: number, error?: string, };

export type FilesKeepParams = { file: FileId, 
/**
 * As in `files.read`: a click on one preview never keeps the next.
 */
generation: number, };

export type FilesPlaceParams = { file: FileId, 
/**
 * As in `files.keep`: a click meant for one preview never moves the next.
 */
generation: number, place: FilePlace, };

export type FilesCloseParams = { file: FileId, 
/**
 * As in `files.keep`: a click meant for one preview never closes the next.
 */
generation: number, 
/**
 * The pane's `opens` as the person closed it: opened again since, it stays, and the close is refused (`changed`). Without it
 * the pane closes however often it was opened.
 */
opens?: number, };

export type FilePaneData = { file: FileInfo, };

export type FileClosedData = { project: ProjectId, file: FileId, };

export type FileChangedData = { project: ProjectId, file: FileId, 
/**
 * The pane's when it changed.
 */
generation: number, 
/**
 * The `files.save` that wrote it, so a window knows its own. Absent: somebody else did.
 */
save?: number, };

export type AgentId = string;

export type Choice = { id: string, label: string, };

export type AgentModel = { id: string, label: string, efforts?: Array<Choice>, };

export type AgentState = "ready" | "notInstalled" | "notSignedIn" | "notApproved" | "failed" | "checking";

export type AgentInfo = { id: AgentId, 
/**
 * Its adapter plugin.
 */
plugin: PluginId, label: string, 
/**
 * One grapheme.
 */
mark: string, state: AgentState, version?: string, 
/**
 * The adapter's own words about its state.
 */
note?: string, 
/**
 * When `detect` last answered, RFC 3339.
 */
checkedAt?: string, 
/**
 * The prefixes it refuses beside core's `/ ! # &`.
 */
refuses: Array<string>, 
/**
 * It has an isolated mode.
 */
isolated: boolean, 
/**
 * It answers the latest reply.
 */
replies: boolean, 
/**
 * How agentloft installs it on this computer; absent for an agent it has no installer for.
 */
installer?: AgentInstaller, 
/**
 * Whether its program is on this computer, by a look alone (nothing is run); absent until agentloft looked, and
 * for an agent it has no installer for.
 */
found?: boolean, 
/**
 * Its install, from the person's press until the agent opens or its tab is closed.
 */
installing?: AgentInstall, 
/**
 * A line that adds its program's folder to the PATH of the person's shell, for terminals outside agentloft; absent
 * when that shell finds it. Shown to copy, never run.
 */
pathLine?: string, 
/**
 * A system package that makes it work better and is missing here, and the command that installs it: shown to copy,
 * never run.
 */
advice?: AgentAdvice, 
/**
 * Every list starts with "Default" (id `default`), which passes nothing to the agent.
 */
models: Array<AgentModel>, efforts: Array<Choice>, };

export type AgentInstaller = { 
/**
 * Who makes it: "Anthropic".
 */
by: string, 
/**
 * The account it asks for: "You sign in with your Claude account."
 */
account: string, 
/**
 * The maker's command, exactly as it runs.
 */
command: string, 
/**
 * The program's name.
 */
program: string, 
/**
 * Where the program goes, from the home folder: "~/.local/bin/claude".
 */
to: string, };

export type InstallState = "next" | "running" | "installed" | "failed";

export type InstallTrouble = "unreachable" | "declined" | "noCurl" | "diskFull" | "noMemory" | "notFound" | "broken" | "other";

export type AgentInstall = { state: InstallState, 
/**
 * The tab its installer runs in, or ran in; absent while it is next.
 */
terminal?: TerminalId, trouble?: InstallTrouble, 
/**
 * The site the installer comes from: "claude.ai".
 */
from: string, 
/**
 * It runs for a long time already (ten minutes): it may have stopped, or the way to it is slow. It is never ended.
 */
slow?: boolean, 
/**
 * A command that helps with the trouble (it installs curl): shown to copy, never run.
 */
help?: string, };

export type AgentAdvice = { 
/**
 * "bubblewrap".
 */
package: string, command: string, };

export type AgentsInstallParams = { 
/**
 * The project the installers' tabs open in.
 */
project: ProjectId, 
/**
 * Which agents, in order; each must have an `installer`. One is installed at a time on a computer, the others wait.
 */
agents: Array<AgentId>, cols: number, rows: number, };

export type AgentsInstallResult = { 
/**
 * The tab of the install that runs now, when it is one of these; absent when they all wait for another.
 */
terminal?: TerminalId, 
/**
 * That tab's project: another window may have asked for the same install first, in another one.
 */
project?: ProjectId, };

export type AgentsCheckParams = { 
/**
 * One agent; absent, every adapter that is on.
 */
agent?: AgentId, };

export type AgentStatus = "starting" | "busy" | "waiting" | "needsYou" | "exited" | "unknown";

export type AgentNote = "noAdapter" | "adapterOff" | "adapterRestarting" | "adapterFailed" | "replaying" | "noStatusYet" | "resuming" | "resumeFailed" | "noSession" | "startFailed" | "guestStarted" | "waitingForDraft" | "waitingForTurn" | "deliveryNotStarted";

export type TabAgent = { agent: AgentId, label: string, mark: string, 
/**
 * The model's label, as `detect` listed it.
 */
model?: string, status: AgentStatus, isolated: boolean, 
/**
 * The adapter plugin that claims it; absent when none does (`why` says `noAdapter`).
 */
adapter?: PluginId, effort?: string, why?: AgentNote, 
/**
 * Texts waiting in the send gate.
 */
queued: number, 
/**
 * A resumed run exited within moments: "Start a new session" is the first action.
 */
freshOffer: boolean, 
/**
 * The agent's name its opener gave it (a plugin, when it opened the tab); absent when none was given. A tab is
 * named by the person's title, else this, else the program's title, else the agent's label.
 */
name?: string, 
/**
 * The agent tab whose act opened this one (an agent that ran a plugin's command), so a window can mark it.
 */
openedBy?: TerminalId, };

export type SessionId = string;

export type SendId = string;

export type SendOutcomeKind = "delivered" | "dropped" | "refused";

export type SendRefusal = "notAnAgent" | "prefix" | "control" | "limited";

export type DropReason = "closed" | "cleared" | "cancelled" | "adapterOff" | "senderGone";

export type SendReason = SendRefusal | DropReason;

export type AgentsSendTextParams = { placement: PlacementId, 
/**
 * Given for the header button's direct press: the line the window showed beside it. The daemon types the line
 * the view declared with its send default; one that differs from what the window showed is refused (`changed`).
 */
press?: SendPress, };

export type SendPress = { typed?: string, };

export type AgentsSendTextResult = { 
/**
 * The send's id, which the view's backend saw too.
 */
send: SendId, text: string, 
/**
 * One line the backend asks to type after the text, before its Enter, so the agent reads it as the person's own
 * words (show it in the picker). Pass it on in `agents.send`.
 */
typed?: string, };

export type AgentsItemTextParams = { placement: PlacementId, };

export type AgentsItemTextResult = { 
/**
 * Other people's words, as the view's backend gave them: at most 40 KiB of UTF-8.
 */
text: string, 
/**
 * It was longer.
 */
cut: boolean, };

export type AgentsSendParams = { terminal: TerminalId, text: string, 
/**
 * The view whose "Send to agent" this is: its backend hears the outcome. With a view that has `notes`: core's own
 * send of the item it shows, to an agent of its own project, `typed` one of core's two lines (else bad params); no
 * plugin hears the outcome.
 */
placement?: PlacementId, 
/**
 * The open file whose notes these are, of the agent's own project (else bad params): not with `placement` or
 * `send`. No plugin hears the outcome.
 */
file?: FileId, 
/**
 * The id `agents.sendText` minted for this text.
 */
send?: SendId, 
/**
 * One line typed after the text, before its Enter: the owner's client's own words, set by the popover or a press
 * (the view's line, as the person saw it). Only with
 * `placement` or `file` (else bad params); one line of at most 200 characters, no control or format character, no `@`,
 * not starting with a space or a refused sign: else the send is refused, its text with it. With `send` it is the
 * line `agents.sendText` gave under that id, or absent when it gave none: else bad params.
 */
typed?: string, };

export type AgentsSendResult = { send: SendId, };

export type AgentsSendIdParams = { send: SendId, };

export type AgentsTerminalParams = { terminal: TerminalId, };

export type QueuedFrom = { "kind": "you" } | { "kind": "plugin", plugin: PluginId, name: string, } | { "kind": "room" };

export type QueuedSend = { send: SendId, from: QueuedFrom, 
/**
 * The text's first 80 characters.
 */
preview: string, };

export type AgentsQueueResult = { queued: Array<QueuedSend>, 
/**
 * What became of the person's last sends to this agent, oldest first: a window whose connection was away did not
 * hear it. The daemon keeps a few, until it ends.
 */
settled: Array<AgentsOutcomeData>, };

export type AgentHookParams = { 
/**
 * The CLI's event name, `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`.
 */
event: string, 
/**
 * The CLI's JSON on standard input; absent when there was none, it was not JSON, or it was cut.
 */
payload?: JsonValue, 
/**
 * The payload was over [`MAX_HOOK_PAYLOAD`] and left out.
 */
cut?: boolean, };

export type AgentsOutcomeData = { send: SendId, terminal: TerminalId, outcome: SendOutcomeKind, reason?: SendReason, };

export type EntryPlace = "tab" | "split" | "bottom" | "right" | "left" | "overlay";

export type Shortcut = { code: string, ctrl: boolean, alt: boolean, shift: boolean, meta: boolean, };

export type Preset = "cmd" | "ctrl" | "ctrlShift";

export type KeyPreset = { mac: Preset, other: Preset, };

export type WhenAppQuits = "keep" | "stop";

export type PluginId = string;

export type PlacementId = number;

export type PageId = number;

export type RoomId = number;

export type FileId = number;

export type InstanceId = number;

export type CallId = number;

export type SubId = number;

export type StreamId = number;

export type ChildId = number;

export type HoldId = number;

export type StageId = string;

export type GrantId = string;

export type BlobRef = { 
/**
 * 128 random bits, hex.
 */
id: string, 
/**
 * Bytes; at most 64 MiB.
 */
size: number, 
/**
 * `type/subtype`, served as the blob's Content-Type.
 */
type: string, };

export type Leaf = TerminalId | { view: PlacementId, } | { page: PageId, } | { room: RoomId, } | { file: FileId, };

export type Manifest = { 
/**
 * The manifest dialect: always 2. A cc-cockpit manifest (`1`) is refused with its own words.
 */
api: number, id: PluginId, 
/**
 * At most 40 characters, shown as text.
 */
name: string, 
/**
 * `MAJOR.MINOR.PATCH`, an optional pre-release, no build metadata.
 */
version: string, 
/**
 * The SDK range it was written for: `^M.m` only.
 */
sdk: string, scope: PluginScope, 
/**
 * Its one backend runs all the time while the plugin is on in any project: from the daemon's start, with no idle stop.
 * App scope only.
 */
keepRunning?: boolean, 
/**
 * The backend's module, relative to the package, `.ts` or `.js`.
 */
main: string, description?: string, author?: string, 
/**
 * An `https:` address.
 */
homepage?: string, icon?: CoreIcon, 
/**
 * Absent or `aware: false`: hidden from guests.
 */
guests?: Guests, 
/**
 * The steps that make the plugin work (a sign-in, a program to install), and whether it has an "it works" check.
 */
setup?: Setup, capabilities: Capabilities, contributes: Contributes, };

export type PluginScope = "app" | "project";

export type Guests = { 
/**
 * The plugin was written with guests in mind: what a guest causes is narrowed, and its views may be shown to
 * guests the owner lets see them.
 */
aware: boolean, };

export type Setup = { steps: Array<SetupStep>, 
/**
 * The plugin answers "it works" (`plugin.check`).
 */
check: boolean, };

export type SetupStep = { id: string, title: string, text: string, button: string, };

export type Capabilities = { 
/**
 * Host names with an optional port, `"public"` (any public host, through the daemon's fetch), and
 * `"$setting:<key>"` for a `host` or a `server` setting (a grant when the owner saves it).
 */
net: Array<string>, 
/**
 * Folders: `$project`, `$data`, `$setting:<key>` for a `folder` setting.
 */
files: Array<FilesGrant>, 
/**
 * Programs: names, absolute paths, or `$setting:<key>` for a `program` or `argv` setting.
 */
run: Array<string>, 
/**
 * Core rights.
 */
protocol: Array<ProtocolRight>, 
/**
 * The hosts it signs in at (OAuth authorization hosts); each is also in `net`.
 */
oauth: Array<string>, };

export type FilesGrant = { 
/**
 * `$project`, `$data` or `$setting:<key>`.
 */
root: string, access: Access, 
/**
 * Paths under the root a write may touch although the deny list protects them (`.git/`), exactly there.
 */
also?: Array<string>, };

export type Access = "read" | "write";

export type ProtocolRight = "notify" | "terminals.open" | "terminals.read" | "files.outside" | "files.open" | "links.open" | "transfers.offer" | "agents.read" | "agents.open" | "agents.send" | "rooms";

export type Contributes = { views: Array<ViewDecl>, actions: Array<ActionDecl>, commands: Array<CommandDecl>, skills: Array<SkillDecl>, 
/**
 * The agent this plugin starts and claims: it is an agent adapter (app scope only).
 */
agent?: AgentDecl, settings?: SettingsDecl, services?: ServicesDecl, overlayTypes: Array<OverlayTypeDecl>, 
/**
 * The kinds of file its views show, each in a pane of its own.
 */
openers?: Array<OpenerDecl>, };

export type ViewHost = "zone" | "slot" | "tab" | "overlay" | "settings" | "file";

export type ViewDecl = { id: string, 
/**
 * The page, relative to the package (`views/editor/index.html`); its folder is what the view's ticket serves.
 */
page: string, hosts: Array<ViewHost>, title: string, icon?: CoreIcon, 
/**
 * The panel a zone view opens in when it names none.
 */
zone?: Zone, 
/**
 * Chords the page takes while it has focus (`Ctrl+Shift+KeyD`); the app's own keys win.
 */
keys?: Array<string>, 
/**
 * The overlay type this view shows, when it opens as a typed overlay.
 */
overlayType?: string, 
/**
 * The person may write notes for an agent on what it shows, and send it with them (ADR 0065): core keeps the notes,
 * draws them and sends. Only with the hosts `tab` and `overlay`; `title` is then also the word for what it shows
 * ("Mail"), and each is opened with a `key`, its item's own.
 */
notes?: boolean, };

export type ActionPlace = "tabMenu" | "terminalHover" | "viewFrame" | "overlayToolbar" | "palette" | "tabSwitch";

export type ActionTargetKind = "terminal" | "view" | "overlay" | "project";

export type ActionOnly = "agentReplies";

export type ActionDecl = { id: string, label: string, icon?: CoreIcon, place: ActionPlace, 
/**
 * For `viewFrame`: which of its own views.
 */
view?: string, 
/**
 * For `overlayToolbar`: overlays of this type, opened by any plugin allowed to.
 */
overlayType?: string, 
/**
 * What it acts on; absent, what its place implies.
 */
targets?: Array<ActionTargetKind>, 
/**
 * Shows only on some of its targets: `agentReplies`, an agent's terminal whose adapter declares `replies`
 * (`tabMenu`, `terminalHover` and `tabSwitch` only).
 */
only?: ActionOnly, };

export type CommandCaller = "agent" | "localShell" | "plugin" | "owner";

export type CommandDecl = { 
/**
 * `[a-z][a-z0-9-]{0,31}`, not a core command.
 */
name: string, summary: string, usage?: string, 
/**
 * It reads its standard input.
 */
stdin: boolean, 
/**
 * Who may run it; absent, every caller.
 */
callers?: Array<CommandCaller>, };

export type SkillDecl = { dir: string, };

export type AgentDecl = { 
/**
 * `[a-z][a-z0-9-]{0,31}`, unique among the adapters that are on.
 */
id: string, 
/**
 * The agent's name, as the + menu shows it.
 */
label: string, 
/**
 * One grapheme, drawn on its tabs.
 */
mark: string, 
/**
 * One-character prefixes refused in sent text, beside core's own (`/ ! # &`). An adapter adds, never removes.
 */
refuses?: Array<string>, 
/**
 * It has an isolated mode; without it, an open that needs isolation is refused.
 */
isolated: boolean, 
/**
 * It answers `latestReply`.
 */
replies: boolean, 
/**
 * A private home core builds before each launch, outside every plugin's folder.
 */
home?: HomeDecl, };

export type HomeDecl = { 
/**
 * The environment variable set to the home's path, `[A-Z_][A-Z0-9_]*`.
 */
env: string, 
/**
 * Paths under the person's home (`~/…`), at most 8.
 */
link?: Array<string>, 
/**
 * Paths under the person's home (`~/…`), at most 8.
 */
copy?: Array<string>, 
/**
 * One folder name in the home that core fills with the skill folders.
 */
skills?: string, 
/**
 * The commands the adapter's files let its agent run without asking, outside the agent's own sandbox: said to the
 * person before they approve the plugin.
 */
allows?: Array<HomeAllow>, };

export type HomeAllow = "aloft room";

export type Detected = { installed: boolean, version?: string, signedIn?: boolean, models: Array<AgentModel>, efforts: Array<Choice>, 
/**
 * Named ways to run the agent that a plugin may ask for when it opens one (`code`, "Code Mode").
 */
modes?: Array<Choice>, note?: string, 
/**
 * Installed but cannot be used, in the adapter's words (an update it needs): the agent shows as failed with them.
 */
unusable?: string, };

export type LaunchInput = { project: ProjectId, 
/**
 * The folder the agent runs in.
 */
folder: string, terminal: TerminalId, 
/**
 * From `detect`'s list; absent: the agent's own. Never on a resume.
 */
model?: string, effort?: string, 
/**
 * One of `detect`'s `modes`, on a resume too.
 */
mode?: string, isolated: boolean, 
/**
 * The skill folder core built; absent when isolated or when no plugin on here has skills.
 */
skills?: string, 
/**
 * The home core is about to build for this terminal; absent without `contributes.agent.home`.
 */
home?: string, 
/**
 * The command line of `aloft hook`, to which the CLI's hooks append the event name.
 */
hook: Array<string>, };

export type ResumeInput = { sessionId: SessionId, project: ProjectId, 
/**
 * The folder the agent runs in.
 */
folder: string, terminal: TerminalId, 
/**
 * From `detect`'s list; absent: the agent's own. Never on a resume.
 */
model?: string, effort?: string, 
/**
 * One of `detect`'s `modes`, on a resume too.
 */
mode?: string, isolated: boolean, 
/**
 * The skill folder core built; absent when isolated or when no plugin on here has skills.
 */
skills?: string, 
/**
 * The home core is about to build for this terminal; absent without `contributes.agent.home`.
 */
home?: string, 
/**
 * The command line of `aloft hook`, to which the CLI's hooks append the event name.
 */
hook: Array<string>, };

export type HomeFile = { 
/**
 * Relative, at most 3 parts, no `..`.
 */
name: string, text: string, };

export type AdapterLaunch = { 
/**
 * The program (a name in the adapter's `run` list), then its arguments.
 */
argv: Array<string>, env?: { [key in string]: string }, 
/**
 * The session this launch starts, when the adapter chooses it (checked by core).
 */
sessionId?: string, title?: string, homeFiles?: Array<HomeFile>, 
/**
 * The agent runs no hook before its first prompt: until its first report, core shows it waiting once its terminal
 * has bracketed paste on (its prompt is up), so a text sent at once goes in as that prompt.
 */
quietUntilPrompt?: boolean, };

export type HookInput = { event: string, payload?: JsonValue, 
/**
 * The payload was too large and left out.
 */
cut?: boolean, terminal: TerminalId, sessionId?: SessionId, project: ProjectId, };

export type HookAnswer = { 
/**
 * `busy`, `waiting` or `needsYou`; any other word is ignored.
 */
status?: string, 
/**
 * Checked by core; a bad one is ignored.
 */
sessionId?: string, title?: string, };

export type ReplyInput = { sessionId: SessionId, terminal: TerminalId, };

export type LatestReply = { markdown: string, 
/**
 * RFC 3339.
 */
at: string, turnId: string, };

export type SendOutcomeData = { id: SendId, 
/**
 * The agent's terminal; absent only for an id minted for a view's popover that never went to an agent (dropped,
 * `cancelled`: the person closed the popover, or it was not used in time or was pushed out by newer ones).
 */
terminal?: TerminalId, outcome: SendOutcomeKind, reason?: SendReason, 
/**
 * The view placement whose "Send to agent" this was.
 */
placement?: PlacementId, 
/**
 * That placement's view, so a backend started by the outcome can route it.
 */
view?: string, };

export type AgentSummary = { terminal: TerminalId, project: ProjectId, agent: AgentId, label: string, mark: string, 
/**
 * The title the person gave the tab, kept current when they rename it; left out when they gave none (never a
 * program's or an adapter's title) and for a guest's act.
 */
title?: string, 
/**
 * The agent's name its opener gave it; left out when none was given and for a guest's act.
 */
name?: string, model?: string, effort?: string, status: AgentStatus, queued: number, isolated: boolean, };

export type HostAgentsListParams = { project?: ProjectId, };

export type HostAgentsListResult = { agents: Array<AgentSummary>, };

export type HostAgentsOpenParams = { project?: ProjectId, agent: AgentId, model?: string, effort?: string, place?: TerminalPlace, 
/**
 * The agent's name, the plugin's word (never the person's title, which it does not replace): one line of plain
 * text, at most 64 characters.
 */
name?: string, 
/**
 * The folder it starts in: a path in the project's folder, relative to it or whole. Absent: the project's folder.
 */
cwd?: string, 
/**
 * One of its adapter's named modes (`detect`'s `modes`), for the agent's whole life.
 */
mode?: string, };

export type HostAgentsSendParams = { terminal: TerminalId, text: string, };

export type HostAgentsCancelParams = { send: SendId, };

export type HostAgentsLatestReplyParams = { terminal: TerminalId, };

export type HostAgentsLatestReplyResult = { 
/**
 * Absent: no reply yet, no session, or the adapter keeps none.
 */
reply: LatestReply | null, };

export type HostRoomsCreateParams = { project?: ProjectId, 
/**
 * One line of plain text, at most 80 characters.
 */
title: string, };

export type HostRoomsCreateResult = { room: RoomId, };

export type HostRoomsListParams = { project?: ProjectId, };

export type HostRoomsListResult = { rooms: Array<RoomInfo>, };

export type HostRoomsOpenParams = { room: RoomId, agent: AgentId, 
/**
 * The member's name, and the agent's.
 */
name: string, coordinator?: boolean, model?: string, effort?: string, place?: TerminalPlace, 
/**
 * The folder it starts in: a path in the project's folder, relative to it or whole. Absent: the project's folder.
 */
cwd?: string, 
/**
 * One of its adapter's named modes (`detect`'s `modes`), for the agent's whole life.
 */
mode?: string, };

export type HostRoomsRemoveParams = { room: RoomId, 
/**
 * The member's name.
 */
name: string, 
/**
 * Also close its tab. It stays when the person ever typed there or sent its agent a text, when an agent asked and it
 * is not a tab that agent reaches (one in a panel, for example), and when the close failed.
 */
close?: boolean, };

export type HostRoomsRemoveResult = { 
/**
 * Its tab closed. Asked for and false: the tab stays, for one of the reasons at `close`, and is the person's to close.
 */
closed: boolean, };

export type HostRoomsInviteParams = { room: RoomId, 
/**
 * The name the member will have.
 */
name: string, coordinator?: boolean, };

export type HostRoomsInviteResult = { 
/**
 * What `aloft room join` takes: once, within ten minutes, in the tab that joins.
 */
invite: string, };

export type HostRoomsSendParams = { room: RoomId, 
/**
 * A member's name, or `all`.
 */
to: string, text: string, };

export type HostRoomsPutDocParams = { room: RoomId, 
/**
 * Under `shared/`: a member's own area is that member's.
 */
path: string, text: string, };

export type SettingsDecl = { fields: Array<Field>, };

export type FieldType = "string" | "integer" | "number" | "boolean" | "choice" | "secret" | "folder" | "program" | "argv" | "host" | "server" | "list";

export type ChoiceOption = { id: string, label: string, };

export type Field = { 
/**
 * `[a-zA-Z][a-zA-Z0-9]{0,40}`.
 */
key: string, type: FieldType, label: string, description?: string, default?: JsonValue, 
/**
 * Each project may have its own value (default no).
 */
perProject: boolean, 
/**
 * `string`: at most 4096.
 */
maxLength?: number, 
/**
 * `string`.
 */
multiline?: boolean, 
/**
 * `integer`, `number`.
 */
min?: number, max?: number, 
/**
 * `choice`.
 */
options?: Array<ChoiceOption>, 
/**
 * `folder`: read or write.
 */
access?: Access, 
/**
 * `folder`: the folder must exist when saved.
 */
mustExist?: boolean, 
/**
 * `argv`, `list`: at most 100.
 */
maxItems?: number, 
/**
 * `list`: the fields of each item (no `secret`, no `list`).
 */
of?: Array<Field>, };

export type ServicesDecl = { 
/**
 * Name → the version it provides, `M.m`.
 */
provides: { [key in string]: string }, 
/**
 * Name → the range it needs, `^M.m`.
 */
uses: { [key in string]: string }, 
/**
 * Names whose every provider in the project it calls.
 */
collects: Array<string>, };

export type OverlayTypeDecl = { name: string, schema: Array<Field>, };

export type OpenerDecl = { id: string, 
/**
 * What the file's bar calls it.
 */
title: string, 
/**
 * One of the plugin's views, with the host `file`.
 */
view: string, 
/**
 * Endings (`.pdf`, `.d.ts`) and whole names (`Dockerfile`), in any case. `*` is every text file, for a general
 * editor: it never comes before an opener that names the file's kind.
 */
files: Array<string>, 
/**
 * Where a file opens when the person names no place; absent, a tab. A file an agent opens is always a tab.
 */
place?: FilePlace, 
/**
 * It also changes the files opened with it.
 */
write: boolean, };

export type GuestAccess = "read" | "write";

export type FromPrincipal = { "kind": "owner" } | { "kind": "guest", access: GuestAccess, } | { "kind": "agent", terminal: TerminalId, } | { "kind": "localShell" } | { "kind": "plugin", plugin: PluginId, };

export type From = { principal: FromPrincipal, 
/**
 * The client connection the person acted in, when there is one.
 */
client?: number, project?: ProjectId, 
/**
 * The plugins a service call passed through, oldest first, at most 8 (informational).
 */
chain?: Array<PluginId>, 
/**
 * Set on a call a guest's act started further up a service chain (the principal is then the consumer plugin):
 * the backend is narrowed for it as for that guest.
 */
guest?: GuestAccess, 
/**
 * Set on a service call that carries the owner's click, handed on by the calling plugin (still the principal): the
 * window of that click. It allows one act there: the plugin's own sign-in, or its own view to the front.
 */
handed?: number, 
/**
 * Set on a call that an agent's command started further up a service chain (the principal is then the plugin that
 * called): the agent's terminal. It says who began it, and grants nothing.
 */
agent?: TerminalId, };

export type PluginErrorCode = "refused" | "badParams" | "limited" | "failed" | "timeout" | "cancelled" | "unavailable";

export type AgentloftError = { code: PluginErrorCode, message: string, reason?: string, 
/**
 * With `limited`: milliseconds until the call may succeed.
 */
retryMs?: number, };

export type StopReason = "idle" | "disabled" | "update" | "uninstall" | "restart" | "daemonStop";

export type CallPayload = { "kind": "view.connect", "payload": { instance: InstanceId, placement: PlacementId, view: string, host: ViewHost, 
/**
 * Never for a guest's instance.
 */
params?: JsonValue, 
/**
 * Whether the page is in sight as this is sent; `view.shown` and `view.hidden` follow its changes.
 */
shown: boolean, } } | { "kind": "view.message", "payload": { instance: InstanceId, data: JsonValue, gesture: boolean, req?: number, } } | { "kind": "view.disconnect", "payload": { instance: InstanceId, } } | { "kind": "view.shown", "payload": { instance: InstanceId, } } | { "kind": "view.hidden", "payload": { instance: InstanceId, } } | { "kind": "action", "payload": { action: string, target: ActionTarget, } } | { "kind": "command", "payload": { run: number, name: string, argv: Array<string>, 
/**
 * Base64.
 */
stdin?: string, cwd: string, } } | { "kind": "service", "payload": { name: string, method: string, args: JsonValue, } } | { "kind": "serviceEvent", "payload": { name: string, event: string, data: JsonValue, } } | { "kind": "timer", "payload": { name: string, } } | { "kind": "setup", "payload": { step: string, } } | { "kind": "check", "payload": Record<symbol, never> } | { "kind": "sendText", "payload": { id: SendId, placement: PlacementId, } } | { "kind": "itemText", "payload": { placement: PlacementId, view: string, key: string, } } | { "kind": "sendOutcome", "payload": SendOutcomeData } | { "kind": "agent.detect", "payload": Record<symbol, never> } | { "kind": "agent.launch", "payload": LaunchInput } | { "kind": "agent.resume", "payload": ResumeInput } | { "kind": "agent.hook", "payload": HookInput } | { "kind": "agent.trusted", "payload": { folder: string, } } | { "kind": "agent.reply", "payload": ReplyInput } | { "kind": "ownFile.stat", "payload": { key: string, } } | { "kind": "ownFile.read", "payload": { key: string, revision: string, at: number, length: number, } } | { "kind": "ownFile.write", "payload": { key: string, revision: string, 
/**
 * Base64.
 */
bytes: string, } } | { "kind": "stop", "payload": { reason: StopReason, } } | { "kind": "abort", "payload": { call: CallId, } } | { "kind": "signal", "payload": { sub: SubId, data: JsonValue, } };

export type PluginCallData = { 
/**
 * The backend's own plugin (the target of the grant check).
 */
plugin: PluginId, call: CallId, 
/**
 * Who caused it; absent for the daemon's own calls (a timer, a stop, a signal).
 */
from?: From, 
/**
 * Milliseconds left to answer; absent for an unanswered kind.
 */
deadline?: number, } & ({ "kind": "view.connect", "payload": { instance: InstanceId, placement: PlacementId, view: string, host: ViewHost, 
/**
 * Never for a guest's instance.
 */
params?: JsonValue, 
/**
 * Whether the page is in sight as this is sent; `view.shown` and `view.hidden` follow its changes.
 */
shown: boolean, } } | { "kind": "view.message", "payload": { instance: InstanceId, data: JsonValue, gesture: boolean, req?: number, } } | { "kind": "view.disconnect", "payload": { instance: InstanceId, } } | { "kind": "view.shown", "payload": { instance: InstanceId, } } | { "kind": "view.hidden", "payload": { instance: InstanceId, } } | { "kind": "action", "payload": { action: string, target: ActionTarget, } } | { "kind": "command", "payload": { run: number, name: string, argv: Array<string>, 
/**
 * Base64.
 */
stdin?: string, cwd: string, } } | { "kind": "service", "payload": { name: string, method: string, args: JsonValue, } } | { "kind": "serviceEvent", "payload": { name: string, event: string, data: JsonValue, } } | { "kind": "timer", "payload": { name: string, } } | { "kind": "setup", "payload": { step: string, } } | { "kind": "check", "payload": Record<symbol, never> } | { "kind": "sendText", "payload": { id: SendId, placement: PlacementId, } } | { "kind": "itemText", "payload": { placement: PlacementId, view: string, key: string, } } | { "kind": "sendOutcome", "payload": SendOutcomeData } | { "kind": "agent.detect", "payload": Record<symbol, never> } | { "kind": "agent.launch", "payload": LaunchInput } | { "kind": "agent.resume", "payload": ResumeInput } | { "kind": "agent.hook", "payload": HookInput } | { "kind": "agent.trusted", "payload": { folder: string, } } | { "kind": "agent.reply", "payload": ReplyInput } | { "kind": "ownFile.stat", "payload": { key: string, } } | { "kind": "ownFile.read", "payload": { key: string, revision: string, at: number, length: number, } } | { "kind": "ownFile.write", "payload": { key: string, revision: string, 
/**
 * Base64.
 */
bytes: string, } } | { "kind": "stop", "payload": { reason: StopReason, } } | { "kind": "abort", "payload": { call: CallId, } } | { "kind": "signal", "payload": { sub: SubId, data: JsonValue, } });

export type ListSignal = { "snapshot": JsonValue };

export type StorageSignal = { "snapshot": Array<StorageKey> } | { "change": StorageChange };

export type StorageChange = { key: string, 
/**
 * Absent: the key was deleted.
 */
revision?: string, };

export type FilesSignal = { "ready": boolean } | { "change": FileChange } | { "gone": boolean } | { "overflow": boolean };

export type FileChange = { name: string, 
/**
 * Absent: the name is gone from the folder.
 */
entry?: FileEntry, };

export type HandleOutcome = { "closed": { 
/**
 * `person`, `plugin`, `project` (its project was removed) or another word.
 */
how: string, } } | { "ended": { code?: number, } } | { "exit": { code?: number, signal?: string, } };

export type CommandReply = { 
/**
 * Base64.
 */
stdout?: string, 
/**
 * Base64.
 */
stderr?: string, code?: number, };

export type SendTextReply = { text: string, };

export type ItemTextReply = { text: string, };

export type OwnFile = { 
/**
 * Its name with its ending, which the person's rules go by.
 */
name: string, 
/**
 * Where it is, in the plugin's own words, for the person: the record it belongs to.
 */
within?: string, 
/**
 * In bytes, 16 MiB at most.
 */
size: number, 
/**
 * Any change to the content changes it.
 */
revision: string, 
/**
 * The person may change it.
 */
write: boolean, };

export type OwnFilePart = { 
/**
 * Base64.
 */
bytes: string, };

export type OAuthReason = "denied" | "invalidGrant" | "invalidClient" | "timeout" | "cancelled" | "locked" | "badResponse" | "noClient" | "noClick" | "elsewhere" | "notAllowed" | "busy" | "notFound";

export type OverlayData = { type: string, data: JsonValue, };

export type ActionTarget = { "terminal": TerminalId } | { "view": PlacementId } | { "overlay": OverlayData } | { "project": ProjectId };

export type ActionState = { hidden?: boolean, disabled?: boolean, pressed?: boolean, busy?: boolean, 
/**
 * Replaces the manifest's label (plain text, capped).
 */
label?: string, badge?: string, };

export type ActionTargetState = { target: ActionTarget, 
/**
 * The project the target is in: a typed overlay's data can be the same in two projects, with its own state in
 * each.
 */
project?: ProjectId, hidden?: boolean, disabled?: boolean, pressed?: boolean, busy?: boolean, 
/**
 * Replaces the manifest's label (plain text, capped).
 */
label?: string, badge?: string, };

export type ActionInfo = { plugin: PluginId, action: string, place: ActionPlace, label: string, icon?: CoreIcon, targets: Array<ActionTargetState>, 
/**
 * The manifest's `only`: the client shows the action only on the targets it names.
 */
only?: ActionOnly, };

export type ActionPressParams = { project: ProjectId, plugin: PluginId, action: string, target: ActionTarget, };

export type HostActionsUpdateParams = { action: string, 
/**
 * Absent: the state on every target.
 */
target?: ActionTarget, state: ActionState, project?: ProjectId, };

export type HostActionsWatchParams = { action: string, };

export type SubResult = { sub: SubId, };

export type Backend = "up" | "restarting" | "stopped";

export type ViewInfo = { placement: PlacementId, 
/**
 * Absent for a plugin's settings view.
 */
project?: ProjectId, plugin: PluginId, 
/**
 * Core chrome names the plugin on every view, guests' included (they get no plugin list).
 */
pluginName: string, pluginIcon?: CoreIcon, 
/**
 * The view's id in the manifest.
 */
view: string, 
/**
 * Where it is now.
 */
place: ViewHost, title: string, badge?: string, meta?: string, backend: Backend, 
/**
 * Some client marks it changed.
 */
dirty: boolean, 
/**
 * The hosts its manifest lists ("Move to…" offers these).
 */
hosts: Array<ViewHost>, overlayType?: OverlayData, 
/**
 * The plugin that opened it, when it is a typed overlay another plugin opened.
 */
opener?: PluginId, 
/**
 * The chords its page takes while it has focus (the manifest's `keys`): the client forwards only the others.
 */
keys?: Array<string>, 
/**
 * Where its notes go by default: the owner's only (a guest's view never carries it).
 */
sendTo?: SendTo, 
/**
 * The pane it shows the file of, when its place is `file`: the owner's only, as such a view is.
 */
file?: ViewFile, 
/**
 * What it shows, for the person's notes: its manifest says `notes`. The owner's only.
 */
notes?: ViewNotes, };

export type ViewFile = { file: FileId, generation: number, 
/**
 * Its opener may change the file.
 */
write: boolean, };

export type ViewNotes = { 
/**
 * Its plugin's own name for it, the same wherever it is open: the notes are kept by the plugin and this.
 */
key: string, 
/**
 * What it is, in a word or two: the view's title in the manifest ("Mail"), never the item's.
 */
kind: string, };

export type SendTo = { 
/**
 * The line the button's direct press types after the text, before its Enter (shown whole beside the button): one
 * line of at most 100 characters, no control or format character, no `@`, not starting with a space or a refused
 * sign. A press types exactly this line, or none when it is absent.
 */
typed?: string, } & ({ "terminal": TerminalId } | { "newTab": { agent: string, model?: string, } });

export type SendTarget = { "terminal": TerminalId } | { "newTab": { agent: string, model?: string, } };

export type ViewLook = { theme: Theme, scheme: Scheme, };

export type ViewAttachParams = { placement: PlacementId, 
/**
 * This client's look, so the page's first paint has it.
 */
look?: ViewLook, };

export type ViewAttachResult = { instance: InstanceId, url: string, nonce: string, 
/**
 * The opener's params: an owner's instance only.
 */
params?: JsonValue, from: From, 
/**
 * The page may know which tab its window shows (ADR 0073): the version it is of has the right `terminals.read`. Never
 * for a guest's.
 */
shownTab?: boolean, };

export type ViewInstanceParams = { placement: PlacementId, instance: InstanceId, };

export type ViewShownParams = { placement: PlacementId, instance: InstanceId, shown: boolean, };

export type ViewPostParams = { placement: PlacementId, instance: InstanceId, data: JsonValue, 
/**
 * The client's own reading of a recent user activation in the frame.
 */
gesture: boolean, 
/**
 * The person's act in the page this message comes from, as this window counts them: the same number is the same
 * act. It is good for one file opened, or one question about the Trash. Absent: none.
 */
act?: number, 
/**
 * A request: the backend's answer comes back as `view.message` with `re`.
 */
req?: number, };

export type ViewDirtyParams = { placement: PlacementId, instance: InstanceId, dirty: boolean, };

export type ViewAct = { "kind": "open", url: string, } | { "kind": "copy", text: string, };

export type ViewActParams = { placement: PlacementId, instance: InstanceId, act: ViewAct, gesture: boolean, 
/**
 * The person's act in the page that this is of, counted as in `view.post`: one that went to another plugin does
 * nothing at once here. Absent: none.
 */
press?: number, };

export type ViewAnswerCloseParams = { placement: PlacementId, ask: number, close: boolean, };

export type ViewCloseParams = { project: ProjectId, placement: PlacementId, };

export type ViewChangedData = { view: ViewInfo, };

export type ViewRemovedData = { project: ProjectId, placement: PlacementId, };

export type ViewMessageData = { placement: PlacementId, instance: InstanceId, data: JsonValue, 
/**
 * The page's request this answers.
 */
re?: number, error?: AgentloftError, };

export type ViewAskCloseData = { placement: PlacementId, ask: number, };

export type TrashAskData = { ask: number, plugin: PluginId, 
/**
 * In the folder it was granted, as the disk spells it.
 */
path: string, 
/**
 * That folder: this project's...
 */
project?: ProjectId, 
/**
 * ...or one of the plugin's settings, by its whole path.
 */
folder?: string, 
/**
 * `link`: the link goes, not what it leads to.
 */
kind: FileKind, 
/**
 * How many files a folder has in it.
 */
files: number, 
/**
 * They were not all counted: there are more.
 */
more: boolean, };

export type TrashAskEndedData = { ask: number, };

export type TrashAnswerParams = { ask: number, trash: boolean, };

export type Effect = { "kind": "open", url: string, } | { "kind": "copy", text: string, } | { "kind": "focus", placement: PlacementId, } | { "kind": "reveal", target: RevealTarget, } | { "kind": "openFile", project: ProjectId, path: string, line?: number, place?: FilePlace, keep: boolean, } | { "kind": "openFileWith", project: ProjectId, path: string, } | { "kind": "revealFile", project: ProjectId, path: string, } | { "kind": "downloadFile", project: ProjectId, path: string, } | { "kind": "showFileTypes", } | { "kind": "nothing", };

export type RevealTarget = { "terminal": TerminalId } | { "placement": PlacementId };

export type ClientEffectData = { placement?: PlacementId, plugin: PluginId, effect: Effect, 
/**
 * The daemon's verdict: a gesture came within 2 s, so the client acts at once; else it shows the one-click notice.
 */
click: boolean, 
/**
 * The click was made in another plugin's page, which handed it on: this effect is what it was for, so the window counts
 * it as used, and nothing is left of it for the page that comes to the front.
 */
handed?: boolean, };

export type NoticeLevel = "info" | "warn" | "error";

export type NoticeShowData = { plugin: PluginId, text: string, level: NoticeLevel, placement?: PlacementId, 
/**
 * The project the notice is about: a client shows it only in that project's windows. None: every window.
 */
project?: ProjectId, };

export type Focus = "take" | "mark" | "none";

export type HostViewsOpenParams = { view: string, host: ViewHost, project?: ProjectId, 
/**
 * One placement per key: opening it again answers the same one. A view with `notes` needs one.
 */
key?: string, 
/**
 * Given to owner instances only; kept with the placement.
 */
params?: JsonValue, title?: string, 
/**
 * An overlay's size, percent of the window.
 */
size?: number, focus?: Focus, client?: number, overlay?: OverlayData, 
/**
 * Where the view's notes go by default (its backend needs `agents.send`); kept with the placement. A view with
 * `notes` in its manifest needs no right for a new tab, and declares no line: core sends, with its own.
 */
sendTo?: SendTo, };

export type HostViewsOpenResult = { placement: PlacementId, 
/**
 * Its outcome (`closed { how }`) arrives on this.
 */
sub: SubId, };

export type HostPlacementParams = { placement: PlacementId, };

export type HostViewsRevealParams = { placement: PlacementId, client: number, };

export type HostViewsSetParams = { placement: PlacementId, title?: string, 
/**
 * `""` clears it.
 */
badge?: string, meta?: string, 
/**
 * Where the view's notes go by default; `null` clears it.
 */
sendTo?: SendTo | null, };

export type HostViewsListParams = { view?: string, project?: ProjectId, };

export type PlacementInfo = { placement: PlacementId, view: string, project?: ProjectId, host: ViewHost, key?: string, params?: JsonValue, 
/**
 * The backend's handle on the placement, as `host.views.open` answers it: its close is signalled there. Absent
 * when the backend is not running.
 */
sub?: SubId, };

export type HostViewsListResult = { placements: Array<PlacementInfo>, };

export type HostViewsPostParams = { placement: PlacementId, instance: InstanceId, data: JsonValue, 
/**
 * The page's request this answers.
 */
re?: number, error?: AgentloftError, };

export type HostViewsWatchParams = { view?: string, };

export type ViewInstanceInfo = { placement: PlacementId, instance: InstanceId, view: string, 
/**
 * Who acts in it, as each message from it says.
 */
from: From, shown: boolean, };

export type TerminalPlace = { "kind": "tab" } | { "kind": "beside", terminal: TerminalId, } | { "kind": "into", terminal: TerminalId, } | { "kind": "overlay", size?: number, };

export type RootPath = { root: FileRoot, 
/**
 * Relative, `/`-separated; `""` is the root.
 */
path: string, };

export type HostTerminalsOpenParams = { project?: ProjectId, launch: Launch, cwd?: RootPath, title?: string, place?: TerminalPlace, key?: string, focus?: Focus, };

export type HostTerminalsOpenResult = { terminal: TerminalId, 
/**
 * Its end (`ended { code }`) arrives on this.
 */
sub: SubId, };

export type HostTerminalParams = { terminal: TerminalId, };

export type HostTerminalsListParams = { project?: ProjectId, };

export type TerminalSummary = { terminal: TerminalId, project: ProjectId, title: string, 
/**
 * It is running.
 */
running: boolean, 
/**
 * This plugin opened it.
 */
mine: boolean, };

export type HostTerminalsListResult = { terminals: Array<TerminalSummary>, };

export type HostTerminalsRevealParams = { terminal: TerminalId, client: number, };

export type HostLinksOpenParams = { url: string, client: number, };

export type PluginKey = { plugin: PluginId, action: string, shortcut: Shortcut, };

export type CommandRunParams = { 
/**
 * The caller's own id for this run, scoped to its connection (`command.abort` names it).
 */
run: number, name: string, argv: Array<string>, 
/**
 * Base64, at most 1 MiB of bytes.
 */
stdin?: string, cwd: string, 
/**
 * The local shell's `--project`, or an owner connection's project; an agent's and a child's are their own.
 */
project?: ProjectId, };

export type CommandRunResult = { 
/**
 * Base64.
 */
stdout: string, 
/**
 * Base64.
 */
stderr: string, code: number, 
/**
 * The command goes on as one of the caller's own (ADR 0075): `aloft` starts what the caller typed after `--`.
 */
run?: CommandGoesOn, };

export type CommandGoesOn = { 
/**
 * By the name of the variable; each is in the caller's arguments before `--`, as `NAME=…`.
 */
env: { [key in string]: string }, 
/**
 * What `aloft` hides wherever the command prints it.
 */
hide?: Array<string>, };

export type CommandAbortParams = { run: number, };

export type CommandInfo = { name: string, plugin: PluginId, description?: string, };

export type CommandListResult = { commands: Array<CommandInfo>, };

export type Tone = "run" | "write" | "net" | "page" | "read" | "other";

export type WordPart = string | { code: string, };

export type Permission = { key: string, tone: Tone, icon?: CoreIcon, text: Array<WordPart>, 
/**
 * A second sentence, shown smaller.
 */
more?: string, 
/**
 * New in this update.
 */
new?: boolean, };

export type PluginSource = { "kind": "linked", path: string, } | { "kind": "git", url: string, tag: string, commit: string, } | { "kind": "index", id: string, url: string, tag: string, commit: string, } | { "kind": "bundled", path: string, };

export type StagedPlugin = { id: PluginId, name: string, version: string, author?: string, icon?: CoreIcon, description?: string, };

export type InstalledVersion = { version: string, source: PluginSource, };

export type OldData = { source: PluginSource, };

export type Staged = { stage: StageId, plugin: StagedPlugin, source: PluginSource, 
/**
 * The manifest's sha256, hex: an approval binds to it.
 */
manifestHash: string, 
/**
 * The words, in the daemon's order; on an update, what is new.
 */
permissions: Array<Permission>, 
/**
 * On an update: what was already allowed.
 */
kept?: Array<Permission>, installed?: InstalledVersion, 
/**
 * An older version than the installed one: approving needs `downgrade: true`.
 */
downgrade: boolean, 
/**
 * Its views can be shown to guests you invite, in a project where you turn that on: said apart from the
 * permissions, which are what it asks for.
 */
guestAware: boolean, 
/**
 * Data kept from an earlier install from another source: approving needs `oldData`.
 */
oldData?: OldData, 
/**
 * The kinds of file that open with it from now on, in lines of plain words: "Opens .sh files, instead of Shell".
 * What is taken from somebody comes first; a line is under 300 characters.
 * Only of a new install, and the person may say no (`openTypes`): an update takes none from anybody.
 */
takes?: Array<string>, };

export type PluginState = "ok" | "needsApproval" | "revoked";

export type UpdateInfo = { version: string, };

export type TagMoved = { commit: string, };

export type GrantInfo = { key: string, project?: ProjectId, value: JsonValue, };

export type GuestsHeldBy = { project: ProjectId, by: Array<PluginId>, };

export type SetupInfo = { id: string, title: string, text: string, button: string, };

export type DataInfo = { bytes: number, 
/**
 * Every secret it keeps: its secret settings, what it asked to keep, and its sign-ins.
 */
secrets: number, 
/**
 * Of those, its sign-ins.
 */
signIns: number, };

export type PictureKind = "card" | "screenshot";

export type Picture = { width: number, height: number, 
/**
 * Changes with the picture's bytes.
 */
revision: string, };

export type Pictures = { card?: Picture, screenshot?: Picture, };

export type PluginInfo = { id: PluginId, name: string, version: string, author?: string, icon?: CoreIcon, 
/**
 * Its preview images; absent when it has none.
 */
pictures?: Pictures, description?: string, scope: PluginScope, source: PluginSource, 
/**
 * RFC 3339.
 */
approvedAt: string, 
/**
 * The projects it is on in.
 */
on: Array<ProjectId>, 
/**
 * The projects whose guests may see it.
 */
guests: Array<ProjectId>, 
/**
 * Only for a plugin that comes approved with agentloft itself and on in every project (ADR 0059): whether a
 * project added later gets it. `false` once it was turned off everywhere.
 */
newProjects?: boolean, 
/**
 * Those of `guests` where the closure still hides it, each with what holds it back; absent when none.
 */
guestsHeldBy?: Array<GuestsHeldBy>, state: PluginState, revokedReason?: string, update?: UpdateInfo, tagMoved?: TagMoved, guestAware: boolean, hosts: Array<ViewHost>, 
/**
 * Its panels, as its manifest lists them; absent when it has none.
 */
panels?: Array<PanelInfo>, permissions: Array<Permission>, 
/**
 * The kinds of file an update brought, as its manifest writes them; absent when none. A file of such a kind opens
 * with it only where no other plugin and no choice of the person's names it.
 */
updateTypes?: Array<string>, grants: Array<GrantInfo>, 
/**
 * Its standing settings view, when it has one.
 */
settingsView?: PlacementId, setup?: Array<SetupInfo>, 
/**
 * The plugin answers "it works" (`plugin.check`): its manifest's `setup.check`. Absent when it does not.
 */
setupCheck?: boolean, data?: DataInfo, };

export type PanelInfo = { view: string, title: string, };

export type HostState = "absent" | "starting" | "ready" | "stopping" | "failed";

export type HoldInfo = { kind: string, reason?: string, };

export type LastExit = { code?: number, signal?: string, why: string, };

export type HostStatus = { project?: ProjectId, state: HostState, pid?: number, 
/**
 * RFC 3339.
 */
since: string, restarts: number, holds: Array<HoldInfo>, lastExit?: LastExit, };

export type IndexEntry = { id: PluginId, name: string, description: string, repo: string, tag: string, version: string, sdk: string, author?: string, icon?: CoreIcon, };

export type HiddenEntry = { id: PluginId, name: string, 
/**
 * "agentloft >= 1.4".
 */
needs: string, };

export type SecretBackend = "keyfile" | "keychain";

export type SecretState = "ready" | "locked";

export type SecretsInfo = { backend: SecretBackend, state: SecretState, 
/**
 * Only while it is locked.
 */
why?: SecretsWhy, };

export type SecretsWhy = "asking" | "refused" | "missing" | "damaged";

export type SecretsMigrateParams = { to: SecretBackend, };

export type PluginListParams = { 
/**
 * The project the list is for: a project plugin's settings view is that project's. Without it, a project
 * plugin's settings view is absent.
 */
project?: ProjectId, };

export type PluginListResult = { plugins: Array<PluginInfo>, secrets: SecretsInfo, };

export type PluginBundledParams = Record<symbol, never>;

export type PluginBundledResult = { plugins: Array<BundledPlugin>, };

export type BundledPlugin = { id: PluginId, name: string, version: string, icon?: CoreIcon, 
/**
 * Its preview images; absent when it has none.
 */
pictures?: Pictures, };

export type PluginPictureParams = { 
/**
 * An installed plugin, or one that comes with agentloft and waits for its approval.
 */
plugin: PluginId, kind: PictureKind, };

export type PluginPictureResult = { 
/**
 * For one `GET /d/<token>`, within 60 s, while this connection lives. Never shown, never kept.
 */
token: string, };

export type PluginLinkParams = { 
/**
 * An absolute folder on this machine.
 */
path: string, };

export type StageSource = { "kind": "git", url: string, tag: string, } | { "kind": "index", id: PluginId, } | { "kind": "update", plugin: PluginId, } | { "kind": "bundled", id: PluginId, };

export type PluginStageParams = { source: StageSource, };

export type PluginStagedParams = { stage: StageId, };

export type OldDataChoice = "keep" | "delete";

export type PluginApproveParams = { stage: StageId, 
/**
 * Turn it on in this project at once.
 */
enableIn?: ProjectId, 
/**
 * Required when the stage is a downgrade.
 */
downgrade?: boolean, 
/**
 * Required when the stage found data from another source.
 */
oldData?: OldDataChoice, 
/**
 * `false`: the files in the stage's `takes` open as before, and the plugin is only offered under "Open with...".
 */
openTypes?: boolean, 
/**
 * From a desktop window: the system dialog's approval for exactly this install.
 */
approval?: string, };

export type PluginApproveResult = { plugin: PluginInfo, };

export type PluginEnableParams = { plugin: PluginId, 
/**
 * `null`: every project that exists now. A project added later starts with no plugin on, but those that are on from
 * the start (ADR 0059), and turning one of those off with `null` keeps it off there too.
 */
project: ProjectId | null, on: boolean, };

export type PluginPanelOpenParams = { plugin: PluginId, 
/**
 * A project it is on in.
 */
project: ProjectId, 
/**
 * The panel's view.
 */
view: string, };

export type PluginPanelOpenResult = { placement: PlacementId, };

export type PluginVisibilityParams = { plugin: PluginId, project: ProjectId, 
/**
 * A guest-aware plugin's views may be shown to this project's guests (invited to every tab).
 */
guests: boolean, 
/**
 * From a desktop window, to turn guests on: the system dialog's approval.
 */
approval?: string, };

export type PluginPickParams = { project: ProjectId, service: string, 
/**
 * `null`: the default rule.
 */
provider: PluginId | null, };

export type PluginUninstallParams = { plugin: PluginId, 
/**
 * Also delete its data and sign-ins.
 */
deleteData: boolean, };

export type PluginProjectParams = { plugin: PluginId, project?: ProjectId, };

export type PluginParams = { plugin: PluginId, };

export type PluginStatusResult = { hosts: Array<HostStatus>, };

export type PluginLogParams = { plugin: PluginId, 
/**
 * At most 1000; default 200.
 */
lines?: number, };

export type PluginLogResult = { lines: Array<string>, };

export type SettingField = { 
/**
 * The saved value (the project's own where it has one, else the all-projects value); never a secret's.
 */
value?: JsonValue, 
/**
 * `secret` only: whether a value is saved.
 */
set?: boolean, 
/**
 * `[a-zA-Z][a-zA-Z0-9]{0,40}`.
 */
key: string, type: FieldType, label: string, description?: string, default?: JsonValue, 
/**
 * Each project may have its own value (default no).
 */
perProject: boolean, 
/**
 * `string`: at most 4096.
 */
maxLength?: number, 
/**
 * `string`.
 */
multiline?: boolean, 
/**
 * `integer`, `number`.
 */
min?: number, max?: number, 
/**
 * `choice`.
 */
options?: Array<ChoiceOption>, 
/**
 * `folder`: read or write.
 */
access?: Access, 
/**
 * `folder`: the folder must exist when saved.
 */
mustExist?: boolean, 
/**
 * `argv`, `list`: at most 100.
 */
maxItems?: number, 
/**
 * `list`: the fields of each item (no `secret`, no `list`).
 */
of?: Array<Field>, };

export type PluginSettingsGetResult = { fields: Array<SettingField>, };

export type PluginSettingsSetParams = { plugin: PluginId, project?: ProjectId, key: string, 
/**
 * `null` with a project: use the all-projects value. Refused for a field that grants (`badParams`).
 */
value: JsonValue, };

export type PluginSettingsGrantParams = { plugin: PluginId, project?: ProjectId, key: string, value: JsonValue, 
/**
 * Answer the words, save nothing.
 */
preview?: boolean, 
/**
 * From a desktop window: the system dialog's approval for exactly this value.
 */
approval?: string, };

export type PluginSettingsGrantResult = { permission: Permission, };

export type PluginCheckResult = { ok: boolean, message: string, };

export type PluginSetupParams = { plugin: PluginId, project?: ProjectId, step: string, };

export type PluginIndexListParams = { refresh?: boolean, };

export type PluginIndexListResult = { entries: Array<IndexEntry>, hidden: Array<HiddenEntry>, 
/**
 * RFC 3339; absent before the first fetch.
 */
fetched?: string, 
/**
 * The index's address.
 */
source: string, };

export type PluginChangedData = { plugin: PluginInfo, };

export type PluginRemovedData = { plugin: PluginId, };

export type HostChangedData = { plugin: PluginId, host: HostStatus, };

export type HostReadyParams = { 
/**
 * The SDK version the backend's library speaks.
 */
sdk: string, };

export type HostPlugin = { id: PluginId, version: string, dataDir: string, };

export type HostProject = { id: ProjectId, name: string, folder: string, };

export type HostReadyResult = { plugin: HostPlugin, 
/**
 * A project-scoped backend's project.
 */
project?: HostProject, 
/**
 * The manifest's command names: a call for another is refused before it leaves.
 */
commands: Array<string>, };

export type HostReplyParams = { call: CallId, result?: JsonValue, error?: AgentloftError, };

export type HostCancelParams = { 
/**
 * The id of one of this backend's own requests still waiting.
 */
request: number, };

export type HostHoldParams = { 
/**
 * Shown on the plugin's page and in `aloft plugin status`.
 */
reason: string, };

export type HostHoldResult = { hold: HoldId, };

export type HostReleaseParams = { hold: HoldId, };

export type HostUnwatchParams = { sub: SubId, };

export type HostTimersEveryParams = { name: string, 
/**
 * At least 60.
 */
seconds: number, project?: ProjectId, };

export type HostTimersCancelParams = { name: string, project?: ProjectId, };

export type ProjectSummary = { id: ProjectId, name: string, 
/**
 * Only to a plugin on in it.
 */
folder?: string, open: boolean, 
/**
 * An owner client shows it now.
 */
shown: boolean, };

export type HostProjectsListResult = { projects: Array<ProjectSummary>, };

export type HostServicesCallParams = { name: string, method: string, args: JsonValue, project?: ProjectId, 
/**
 * Only this provider: for a service the manifest `collects`, any that is on in the project; for one it only `uses`,
 * the project's pick.
 */
to?: PluginId, 
/**
 * Hands on the owner's click behind this call: it is used up here, and good for one act there (`From.handed`).
 * Without a good click the call is refused, reason `noClick`.
 */
hand?: boolean, };

export type HostServicesCallResult = { result: JsonValue, };

export type HostServiceParams = { name: string, project?: ProjectId, };

export type ServiceProvider = { plugin: PluginId, 
/**
 * The plugin's name, as the owner approved it.
 */
name: string, version: string, };

export type HostServicesAvailableResult = { 
/**
 * `null`: no provider.
 */
provider: ServiceProvider | null, };

export type HostServicesCollectResult = { providers: Array<ServiceProvider>, };

export type HostServicesEmitParams = { name: string, event: string, data: JsonValue, 
/**
 * Only this plugin.
 */
to?: PluginId, project?: ProjectId, };

export type HostProcessesSpawnParams = { argv: Array<string>, cwd?: RootPath, env?: { [key in string]: string }, 
/**
 * A stream the backend opened and writes; absent: no input.
 */
stdin?: StreamId, project?: ProjectId, };

export type HostProcessesSpawnResult = { child: ChildId, stdout: StreamId, stderr: StreamId, 
/**
 * Its exit arrives on this.
 */
sub: SubId, };

export type HostProcessesExecParams = { argv: Array<string>, cwd?: RootPath, env?: { [key in string]: string }, 
/**
 * Base64.
 */
input?: string, 
/**
 * Per stream; default and most 1 MiB.
 */
maxOutputBytes?: number, project?: ProjectId, };

export type HostProcessesExecResult = { code?: number, signal?: string, 
/**
 * Base64.
 */
stdout: string, 
/**
 * Base64.
 */
stderr: string, 
/**
 * Output stopped at `maxOutputBytes`.
 */
truncated: boolean, };

export type KillSignal = "TERM" | "KILL" | "INT" | "HUP";

export type HostProcessesKillParams = { child: ChildId, signal?: KillSignal, };

export type HostProcessesWhichParams = { name: string, };

export type HostProcessesWhichResult = { path?: string, };

export type Store = { "scope": "app" } | { "scope": "project", project?: ProjectId, };

export type HostStorageKeyParams = { store: Store, key: string, };

export type HostStorageGetResult = { value?: JsonValue, revision?: string, };

export type HostStorageSetParams = { store: Store, key: string, value: JsonValue, 
/**
 * Only if the stored revision is this one (`null`: only if absent).
 */
ifRevision?: string | null, };

export type RevisionResult = { revision: string, };

export type HostStorageDeleteParams = { store: Store, key: string, ifRevision?: string, };

export type HostStorageListParams = { store: Store, prefix?: string, after?: string, limit?: number, };

export type StorageKey = { key: string, revision: string, };

export type HostStorageListResult = { keys: Array<StorageKey>, next?: string, };

export type HostStorageWatchParams = { store: Store, prefix?: string, };

export type HostSecretKeyParams = { key: string, project?: ProjectId, };

export type HostSecretValueResult = { value?: string, };

export type HostSecretsSetParams = { key: string, value: string, project?: ProjectId, };

export type HostProjectParams = { project?: ProjectId, };

export type HostSettingsGetResult = { 
/**
 * Key → value, merged (the project's own over the all-projects value); secrets are never here.
 */
values: JsonValue, };

export type HostNotifyParams = { text: string, level?: NoticeLevel, project?: ProjectId, client?: number, };

export type FileRoot = { "kind": "project", project?: ProjectId, } | { "kind": "setting", key: string, project?: ProjectId, };

export type HostFilesReadParams = { root: FileRoot, path: string, maxBytes?: number, };

export type HostFilesReadResult = { revision: string, size: number, 
/**
 * Base64.
 */
bytes?: string, stream?: StreamId, };

export type HostFilesWriteParams = { root: FileRoot, path: string, 
/**
 * Base64, at most 1 MiB; more as a stream.
 */
bytes?: string, stream?: StreamId, 
/**
 * Only if the file's revision is this one; `null`: only if it does not exist.
 */
ifRevision?: string | null, 
/**
 * Mode 0600.
 */
private?: boolean, };

export type HostFilesListParams = { root: FileRoot, path: string, after?: string, limit?: number, 
/**
 * Say of each entry whether git ignores it.
 */
ignored?: boolean, };

export type FileKind = "file" | "dir" | "link" | "other";

export type FileEntry = { name: string, kind: FileKind, size: number, 
/**
 * RFC 3339.
 */
mtime: string, 
/**
 * It is a link that stays inside the grant (`kind` is its target's).
 */
link?: boolean, 
/**
 * Git's ignore files leave it out, when that was asked for.
 */
ignored?: boolean, };

export type HostFilesListResult = { entries: Array<FileEntry>, next?: string, 
/**
 * Names that are not UTF-8, left out.
 */
skipped?: number, };

export type HostFilesPathParams = { root: FileRoot, path: string, };

export type FileStat = { kind: FileKind, size: number, mtime: string, revision: string, link?: boolean, };

export type HostFilesStatResult = { 
/**
 * `null`: it does not exist.
 */
stat: FileStat | null, };

export type HostFilesRenameParams = { root: FileRoot, from: string, to: string, };

export type HostFilesSearchParams = { root: FileRoot, 
/**
 * Split at white space; a file is found when its path has every word, in any case.
 */
words: string, 
/**
 * At most 200, which it is without one.
 */
limit?: number, 
/**
 * Look in what git ignores too.
 */
ignored?: boolean, };

export type FoundFile = { path: string, 
/**
 * `link`: any link; none is followed.
 */
kind: FileKind, ignored?: boolean, };

export type HostFilesSearchResult = { 
/**
 * The best ones first: a name that has the words before a folder that has them, then the shorter path.
 */
files: Array<FoundFile>, 
/**
 * There are more than these, or not everything was looked at.
 */
more: boolean, };

export type HostFilesTrashParams = { root: FileRoot, path: string, 
/**
 * The window of the owner's click behind the call: it asks the person.
 */
client: number, };

export type HostFilesTrashResult = { 
/**
 * False: the person said no.
 */
trashed: boolean, };

export type HostFilesShowParams = { project?: ProjectId, 
/**
 * Relative to the project.
 */
path: string, client: number, };

export type HostFilesShowTypesParams = { client: number, };

export type HostFilesOpenOwnParams = { project?: ProjectId, key: string, client: number, place?: FilePlace, 
/**
 * It stays when the next file is looked at.
 */
keep?: boolean, };

export type HostFilesSaveOwnParams = { project?: ProjectId, key: string, client: number, };

export type HostFilesOwnChangedParams = { key: string, };

export type HostFilesOpenParams = { 
/**
 * From 1.
 */
line?: number, place?: FilePlace, 
/**
 * It stays when the next file is looked at.
 */
keep?: boolean, project?: ProjectId, 
/**
 * Relative to the project.
 */
path: string, client: number, };

export type HostFilesReadOutsideParams = { 
/**
 * Absolute.
 */
path: string, maxBytes?: number, };

export type HostNetFetchPublicParams = { url: string, maxBytes?: number, };

export type ServerMethod = "GET" | "POST";

export type HostNetServerParams = { 
/**
 * The `server` setting that holds the address.
 */
setting: string, method: ServerMethod, 
/**
 * Under the saved address, without a leading slash (`chat/completions`).
 */
path: string, 
/**
 * JSON, as text; with `POST` only.
 */
body?: string, 
/**
 * A `secret` setting whose value goes as `Authorization: Bearer`.
 */
bearer?: string, maxBytes?: number, project?: ProjectId, };

export type HostNetFetchPublicResult = { status: number, type?: string, 
/**
 * Base64.
 */
bytes?: string, stream?: StreamId, };

export type OAuthProvider = { authUrl: string, tokenUrl: string, clientId: string, clientSecret?: string, scopes: Array<string>, params?: { [key in string]: string }, };

export type HostOAuthAuthorizeParams = { provider: OAuthProvider, client?: number, project?: ProjectId, };

export type OAuthToken = { grant: GrantId, accessToken: string, 
/**
 * RFC 3339.
 */
expiresAt: string, grantedScopes: Array<string>, };

export type HostOAuthGrantParams = { grant: GrantId, };

export type HostBlobsPutParams = { type: string, size: number, stream: StreamId, };

export type HostBlobsGetParams = { ref: BlobRef, };

export type HostBlobsGetResult = { type: string, size: number, stream: StreamId, };

export type PrincipalKind = { "kind": "owner", device: DeviceId, trusted: boolean, } | { "kind": "guest", guest: GuestId, project: ProjectId, } | { "kind": "localShell" } | { "kind": "agent", terminal: TerminalId, project: ProjectId, } | { "kind": "plugin", plugin: PluginId, project?: ProjectId, } | { "kind": "pluginChild", plugin: PluginId, project?: ProjectId, };

export type ErrorCode = "notHello" | "unauthenticated" | "protocolMismatch" | "badMessage" | "unknownMethod" | "badParams" | "refused" | "limited" | "failed" | "inputFull" | "timeout" | "cancelled" | "unavailable";

export type WireError = { code: ErrorCode, message: string, 
/**
 * Only with `limited`: milliseconds until the call may succeed.
 */
retryMs?: number, 
/**
 * Only with `failed` from a layout change: why it changed nothing.
 */
refusal?: LayoutRefusal, 
/**
 * A word a program can match (`notBuilt`, `locked`, `backendDown`, …).
 */
reason?: string, };

export type ClientMessage = { "type": "hello", token: string, protocol: number, } | { "type": "request", id: number, method: string, params: JsonValue, 
/**
 * A plugin's backend only: the pending call this request acts for; the daemon applies that cause's narrower
 * rights. From any other connection, or naming no call pending to that backend, the request is refused.
 */
for?: number, 
/**
 * How long the caller waits for a call that may take time; it only narrows the method's own limit.
 */
timeoutMs?: number, };

export type ServerMessage = { "type": "welcome", protocol: number, principal: PrincipalKind, 
/**
 * This connection's id, minted by the daemon, so a client can tell whether it owns a terminal's size.
 */
connection: number, 
/**
 * The web client build this daemon serves (a digest of its files); empty when it serves none. A page whose
 * own build differs, on connect or reconnect, offers a reload: the daemon was updated under it.
 */
client: string, 
/**
 * The daemon's TCP port, on its local socket only, so the desktop app can find the web client of the daemon it
 * confirmed. Absent on the WebSocket.
 */
port?: number, 
/**
 * The release this daemon is (its folder's `VERSION`: `0.1.0-1a2b3c4d5e6f`), on its local socket only, so the
 * desktop app sees when an update left an older one running. Absent for a build that is no release.
 */
release?: string, } | { "type": "response", id: number, result: JsonValue, } | { "type": "error", id: number | null, error: WireError, } | { "type": "event", topic: string, seq: number, data: JsonValue, };

export type Methods = {
  /** Liveness check; answers the daemon's protocol version. Requires `connected`. */
  "system.ping": { params: PingParams; result: PingResult };
  /** The monospace font families installed on the daemon's machine, for the terminal font list. The owner's. Requires `settings.read`. */
  "system.fonts": { params: Empty; result: SystemFontsResult };
  /** The folders under a path as the person types it, to complete a project's folder; never an error. The owner's. Requires `folders.read`. */
  "folders.list": { params: FoldersListParams; result: FoldersListResult };
  /** Everything the caller may see, plus this connection's event seq at that moment. Requires `connected`. */
  "state.sync": { params: StateSyncParams; result: StateSnapshot };
  /** Add a folder as a project; a folder already added is answered with its project, opened. Requires `project.manage`. */
  "project.add": { params: ProjectAddParams; result: ProjectInfo };
  /** Rename a project, change its colour, open or close it (its sessions keep running), or set when closing one of its tabs asks first. Requires `project.edit`. */
  "project.update": { params: ProjectUpdateParams; result: ProjectInfo };
  /** Remove a project: its guests are ended, its terminals killed and its records deleted; the folder stays. Requires `project.manage`. */
  "project.remove": { params: ProjectRemoveParams; result: Empty };
  /** Open a terminal in a project, as a tab or where `place` says; the caller is not attached by it. Requires `terminal.manage`. */
  "terminal.open": { params: TerminalOpenParams; result: TerminalOpenResult };
  /** Open a New tab menu entry where it says; a panel or overlay entry already running is answered instead. Requires `terminal.manage`. */
  "terminal.openEntry": { params: TerminalOpenEntryParams; result: TerminalOpenEntryResult };
  /** Close a terminal and its tab: its process group is killed. Requires `terminal.manage`. */
  "terminal.close": { params: TerminalCloseParams; result: Empty };
  /** Whether a program runs in front in this terminal's shell now, and which; asked before its tab closes. Requires `terminal.manage`. */
  "terminal.foreground": { params: TerminalForegroundParams; result: TerminalForegroundResult };
  /** Which of these words from a terminal's text are files, for the person to click. Nothing is opened, and no folder is asked about. Requires `terminal.manage`. */
  "terminal.paths": { params: TerminalPathsParams; result: TerminalPathsResult };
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
  /** Begin an upload of files dropped on a terminal, 100 at most, to a private folder of the daemon's own that is kept for seven days, once all of them are up. They go up as those of `files.upload`; then `terminal.typeDrop`. Requires `terminal.manage`. */
  "terminal.drop": { params: TerminalDropParams; result: UploadBegun };
  /** Type the paths of the dropped files that went up, quoted for a shell and without Enter: checked and typed in one step, as this connection's own keys. Requires `terminal.manage`. */
  "terminal.typeDrop": { params: TerminalTypeDropParams; result: TerminalTypeDropResult };
  /** "Fit to this screen": this connection takes the size; the terminal takes its viewport. Requires `terminal.write`. */
  "terminal.fit": { params: TerminalFitParams; result: TerminalFitResult };
  /** Report this client's terminal colours, on connect and whenever they change. Requires `connected`. */
  "client.appearance": { params: ClientAppearanceParams; result: Empty };
  /** Change one setting; answers every setting. Requires `settings.edit`. */
  "settings.set": { params: SettingChange; result: Settings };
  /** The daemon's network settings, and what it listens on now. Requires `settings.read`. */
  "network.get": { params: Empty; result: NetworkInfo };
  /** Whether network settings can be saved, and the command that saves them. Requires `settings.read`. */
  "network.check": { params: NetworkCheckParams; result: NetworkCheckResult };
  /** Change where the daemon listens, who may call it and how links start, at once. Requires `access.widen`. */
  "network.set": { params: NetworkSetParams; result: NetworkInfo };
  /** Listen on localhost only and drop the public URL: every connection from elsewhere ends, a caller's own too. Requires `access.narrow`. */
  "network.reset": { params: Empty; result: NetworkInfo };
  /** Whether this daemon is reached through its public URL, tried from here. Requires `settings.edit`. */
  "network.test": { params: Empty; result: NetworkTestResult };
  /** Invite a guest who can watch one project's tabs: a one-time link that expires. Requires `access.invite`. */
  "access.invite": { params: AccessInviteParams; result: AccessInviteResult };
  /** Revoke an invite not yet used; guests it already made stay. Requires `access.narrow`. */
  "access.revokeInvite": { params: AccessRevokeInviteParams; result: Empty };
  /** Remove a guest: its windows are closed at once and its link stops working. Requires `access.narrow`. */
  "access.removeGuest": { params: AccessRemoveGuestParams; result: Empty };
  /** Remove a paired device: its windows are closed at once. This computer cannot be removed. Requires `access.narrow`. */
  "access.removeDevice": { params: AccessRemoveDeviceParams; result: Empty };
  /** The person saw that a client was let in: no window says so any more. Not for that client itself. Requires `access.narrow`. */
  "access.deviceSeen": { params: AccessRemoveDeviceParams; result: Empty };
  /** A one-time link that signs a browser or an app in as the owner (`aloft open`, `aloft link`). Requires `access.widen`. */
  "access.pairLink": { params: AccessPairLinkParams; result: AccessPairLinkResult };
  /** A one-time ticket that signs one desktop window in as this device, for the app's own connection. Requires `access.widen`. */
  "access.windowTicket": { params: Empty; result: AccessWindowTicketResult };
  /** After the person allowed it in a system dialog: a one-time approval for a desktop window's widening call. Requires `access.widen`. */
  "access.approve": { params: AccessApproveParams; result: AccessApproveResult };
  /** Move a pane, split or group: reorder, split beside a pane, group into a tab, take out as a tab, or dock. Requires `layout.edit`. */
  "layout.move": { params: LayoutMoveParams; result: LayoutResult };
  /** Name a split or a group; an empty name clears it. Requires `layout.edit`. */
  "layout.rename": { params: LayoutRenameParams; result: LayoutResult };
  /** "Ungroup all": a split's panes or a group's members become tabs (a split in a group stays a split). Requires `layout.edit`. */
  "layout.dissolve": { params: LayoutDissolveParams; result: LayoutResult };
  /** Open a program over a project's windows, on top of its stack of overlays. Requires `overlay.open`. */
  "overlay.open": { params: OverlayOpenParams; result: OverlayOpenResult };
  /** End an overlay's program and close it; refused for a terminal that is not an overlay now. Requires `frame.edit`. */
  "overlay.close": { params: OverlayCloseParams; result: Empty };
  /** Set a frame's title or buttons; the buttons last as long as this connection. Requires `frame.edit`. */
  "frame.set": { params: FrameSetParams; result: Empty };
  /** A person pressed a frame's button: told to whoever set it, and nothing else. Requires `terminal.write`. */
  "frame.press": { params: FramePressParams; result: Empty };
  /** Show a web page or a local file in a project. An agent's next open replaces its last page, unless `new`. Requires `browser.open`. */
  "browser.open": { params: BrowserOpenParams; result: PageResult };
  /** The person typed another address in a page's address field. Requires `browser.use`. */
  "browser.go": { params: BrowserGoParams; result: PageResult };
  /** What this window loads to show a page now. Requires `browser.use`. */
  "browser.load": { params: PageParams; result: BrowserLoadResult };
  /** How a page's load went in this window: its title, where it moved, or why it failed. Requires `browser.use`. */
  "browser.report": { params: BrowserReportParams; result: Empty };
  /** Load a page again in every window that shows it. Requires `browser.edit`. */
  "browser.reload": { params: PageParams; result: PageResult };
  /** Move a page to the right panel, a tab of its own or an overlay; one already there stays. Requires `browser.use`. */
  "browser.place": { params: BrowserPlaceParams; result: Empty };
  /** Close a page. Requires `browser.edit`. */
  "browser.close": { params: PageParams; result: Empty };
  /** A project's pages; an agent gets the ones it opened. Requires `browser.open`. */
  "browser.list": { params: BrowserProjectParams; result: BrowserListResult };
  /** The folders outside a project it may show files from, and which of them it may change. Requires `folders.allow`. */
  "folders.allowed": { params: FoldersAllowedParams; result: FoldersAllowedResult };
  /** The person lets a project show files from a folder outside it, or also change them. Requires `folders.allow`. */
  "folders.allow": { params: FoldersAllowParams; result: Empty };
  /** Take back a folder outside a project, for showing and for changing. Requires `folders.allow`. */
  "folders.forget": { params: FoldersForgetParams; result: Empty };
  /** Show a project's file in its windows, or run the person's command for it. One already open is brought up, at the new line; an agent's call never puts it over another overlay. Requires `file.open`. */
  "files.open": { params: FilesOpenParams; result: FilesOpened };
  /** What an open file is (size, text or not, whether it can be edited), and a token for its bytes. Requires `file.use`. */
  "files.read": { params: FilesReadParams; result: FilesReadResult };
  /** Save new text over the version of an open file it is based on, never over another: a token for the text. The file stays (`files.keep`). Requires `file.use`. */
  "files.save": { params: FilesSaveParams; result: FilesSaveResult };
  /** Which of these paths, as an open file would link to them, are files that the project may show. Nothing is opened, and no folder is asked about. Requires `file.use`. */
  "files.beside": { params: FilesBesideParams; result: FilesBesideResult };
  /** A token for the bytes of a picture near an open file, of at most 20 MiB. `notFound` for all else: nothing there, not allowed, no picture, too big. Requires `file.use`. */
  "files.picture": { params: FilesPictureParams; result: FilesPictureResult };
  /** Open the file that an open file links to, after the person's click on the link. The plugin whose page it is gets it only when its manifest names that kind of file, and the person's command or the system's app has it only when that plugin may open terminals. Requires `file.use`. */
  "files.follow": { params: FilesFollowParams; result: FilesFollowed };
  /** Make the empty file that an open file links to, after the person's yes to its path: there and nowhere else, in a folder of the project that is there, and only when nothing has its name. Needs an opener that writes. Requires `file.use`. */
  "files.make": { params: FilesMakeParams; result: FilesMakeResult };
  /** A token to save a picture into `images/` beside an open file of the project, after the person's paste or drop: PNG, JPEG, GIF, WebP or AVIF by its bytes, 20 MiB at most, never over a file. Needs an opener that writes. Requires `file.use`. */
  "files.addPicture": { params: FilesAddPictureParams; result: FilesAddPictureResult };
  /** The view of the plugin that opens a file, in its pane; refused while that plugin cannot show it. Requires `file.use`. */
  "files.view": { params: FilesViewParams; result: FilesViewResult };
  /** What a file can be opened with now, for "Open with...". Requires `file.use`. */
  "files.openers": { params: FilesOpenersParams; result: FilesOpenersResult };
  /** Show a file with another opener, and keep it: this once, or every file of its kind from now on. A command takes the place of the file's pane. Requires `file.use`. */
  "files.openWith": { params: FilesOpenWithParams; result: FilesOpened };
  /** What opens which kind of file, in every project where the opener is on. Requires `settings.read`. */
  "files.types": { params: Empty; result: FileTypes };
  /** Choose what opens a kind of file from now on, or take the choice back. Requires `settings.edit`. */
  "files.setType": { params: FilesSetTypeParams; result: FileTypes };
  /** Where a project's file is on this computer, for the system's app and Reveal in Finder. The local socket's alone, without a token: a window never gets it. Requires `file.use`. */
  "files.locate": { params: FilesLocateParams; result: FilesLocateResult };
  /** A token for a file's bytes, or for a folder as a .zip: 2 GB and 20,000 files at most, without .git, links left out. How it goes comes as `files.download.progress`. Requires `file.use`. */
  "files.download": { params: FilesDownloadParams; result: FilesDownloadResult };
  /** End a download this connection asked for. One that has ended already is no error. Requires `file.use`. */
  "files.cancelDownload": { params: FilesCancelDownloadParams; result: Empty };
  /** Begin an upload into a folder of a project: looks at the names and the room on the disk, and writes nothing. Up to 2,000 files, 2 GB each; 1 GB of the disk stays free. Requires `file.use`. */
  "files.upload": { params: FilesUploadParams; result: UploadBegun };
  /** A token for one file of an upload of this connection. Its pieces go in order to a temporary file beside its place, and with the last one it is put there. Requires `file.use`. */
  "files.uploadFile": { params: FilesUploadFileParams; result: FilesUploadFileResult };
  /** End an upload of this connection, done or not: the files in their places stay, and it says which; nothing of the others is left. One that has ended already is no error. Requires `file.use`. */
  "files.endUpload": { params: FilesEndUploadParams; result: FilesEndUploadResult };
  /** Begin a copy of files and folders of this computer that the person dropped on the project in the desktop app here, whose window alone may ask: looks at them and at the names, and writes nothing. Up to 2,000 files, 2 GB each; links and .git are left out. Then `files.startCopy`, and at the end `files.endUpload`. Requires `file.use`. */
  "files.copy": { params: FilesCopyParams; result: CopyBegun };
  /** Copy the files of a copy of this connection. How it goes comes as `files.copy.progress`; `files.endUpload` ends it, also in the middle, and says what is in its place. Requires `file.use`. */
  "files.startCopy": { params: FilesStartCopyParams; result: Empty };
  /** Keep the preview: the next file looked at no longer takes its place. Requires `file.use`. */
  "files.keep": { params: FilesKeepParams; result: FileResult };
  /** Move a file to a tab of its own or an overlay, and keep it; one already there stays. Requires `file.use`. */
  "files.place": { params: FilesPlaceParams; result: Empty };
  /** Close a file's pane. The file itself stays. Requires `file.use`. */
  "files.close": { params: FilesCloseParams; result: Empty };
  /** A room's messages, oldest first, at most 100 a call. Requires `room.read`. */
  "room.messages": { params: RoomMessagesParams; result: RoomMessagesResult };
  /** Every document of a room. Requires `room.read`. */
  "room.docs": { params: RoomParams; result: RoomDocsResult };
  /** One document of a room. Requires `room.read`. */
  "room.doc": { params: RoomDocParams; result: RoomDocResult };
  /** Pause a room: its agents are not told of messages until it is resumed. Requires `room.manage`. */
  "room.pause": { params: RoomParams; result: Empty };
  /** Resume a paused room, and tell everyone with unread messages. Requires `room.manage`. */
  "room.resume": { params: RoomParams; result: Empty };
  /** Tell one member now that messages wait, whatever it was told before. Requires `room.manage`. */
  "room.deliver": { params: RoomMemberParams; result: Empty };
  /** Turn a member's automatic delivery on or off. Requires `room.manage`. */
  "room.auto": { params: RoomAutoParams; result: Empty };
  /** Remove a member. Its tab stays; its unread messages are dropped. Requires `room.manage`. */
  "room.remove": { params: RoomMemberParams; result: Empty };
  /** End a room and tell its members. Its messages and documents can still be read. Requires `room.manage`. */
  "room.end": { params: RoomEndParams; result: Empty };
  /** Delete an ended room with its messages and documents. Requires `room.manage`. */
  "room.delete": { params: RoomParams; result: Empty };
  /** Show a room in the right panel, a tab or an overlay, or move it there. Requires `room.manage`. */
  "room.show": { params: RoomShowParams; result: Empty };
  /** Close a room's pane. The room goes on. Requires `room.manage`. */
  "room.hide": { params: RoomParams; result: Empty };
  /** The caller's own room: its title, its members and what waits for each. Requires `room.use`. */
  "room.status": { params: Empty; result: RoomStatusResult };
  /** Join the room an invite names, as the member it names. An invite works once. Requires `room.use`. */
  "room.join": { params: RoomJoinParams; result: RoomStatusResult };
  /** Leave the caller's room. Its unread messages are dropped. Requires `room.use`. */
  "room.leave": { params: Empty; result: Empty };
  /** Send a message to one member of the caller's room, or to every other one. Requires `room.use`. */
  "room.send": { params: RoomSendParams; result: RoomSendResult };
  /** The caller's unread messages, fenced. They stay unread until confirmed. Requires `room.use`. */
  "room.read": { params: Empty; result: RoomReadResult };
  /** The caller printed these messages: they are read. Requires `room.use`. */
  "room.confirm": { params: RoomConfirmParams; result: Empty };
  /** The documents of the caller's room it may read. Requires `room.use`. */
  "room.myDocs": { params: Empty; result: RoomDocsResult };
  /** One document of the caller's room. One it may not read answers as a missing one. Requires `room.use`. */
  "room.get": { params: RoomGetParams; result: RoomDocResult };
  /** Write a document of the caller's room, or add to its end. Requires `room.use`. */
  "room.put": { params: RoomPutParams; result: Empty };
  /** The agents an entry can start, each with its models and efforts. The owner's. Requires `settings.read`. */
  "agents.list": { params: Empty; result: AgentsListResult };
  /** "Check again": ask the adapters what is installed and signed in; `agents.changed` follows. Requires `settings.edit`. */
  "agents.check": { params: AgentsCheckParams; result: Empty };
  /** Run the makers' own installers, the daemon's fixed commands, each in a tab of its own, one after the other. The person's, from a window. Requires `agents.install`. */
  "agents.install": { params: AgentsInstallParams; result: AgentsInstallResult };
  /** "Not now": the question which agents the person wants is not asked again on this computer. An install takes it back. Requires `agents.install`. */
  "agents.notNow": { params: Empty; result: Empty };
  /** The text a view's "Send to agent" sends, from its backend; mints the send's id. The owner's. Requires `agents.send`. */
  "agents.sendText": { params: AgentsSendTextParams; result: AgentsSendTextResult };
  /** The text of the item a view with `notes` shows, from its backend, for the person's send. The owner's. Requires `agents.send`. */
  "agents.itemText": { params: AgentsItemTextParams; result: AgentsItemTextResult };
  /** The person's own send to an agent, through the send gate; its outcome follows as `agents.outcome`. Requires `agents.send`. */
  "agents.send": { params: AgentsSendParams; result: AgentsSendResult };
  /** Take back one queued send ("Don't send"): it is dropped, `cancelled`. Requires `agents.send`. */
  "agents.cancel": { params: AgentsSendIdParams; result: Empty };
  /** Drop every text queued for an agent (`cleared`). Requires `agents.send`. */
  "agents.clear": { params: AgentsTerminalParams; result: Empty };
  /** The texts queued for an agent, oldest first, with their senders. The owner's. Requires `agents.send`. */
  "agents.queue": { params: AgentsTerminalParams; result: AgentsQueueResult };
  /** `aloft hook <event>`: an agent's CLI reports a hook; only that terminal's agent, for its own terminal. Requires `agent.hook`. */
  "agent.hook": { params: AgentHookParams; result: Empty };
  /** "Stop agentloft and all sessions": every program ends and the daemon exits; connections close with 4410. Requires `daemon.stop`. */
  "daemon.stop": { params: Empty; result: Empty };
  /** The installed plugins, and the secret store's state. Requires `plugin.read`. */
  "plugin.list": { params: PluginListParams; result: PluginListResult };
  /** Try a locked secret store again; the system may ask the person first. Requires `settings.edit`. */
  "secrets.unlock": { params: Empty; result: SecretsInfo };
  /** Move the secret store's key. The secrets stay. The local shell's. Requires `secrets.move`. */
  "secrets.migrate": { params: SecretsMigrateParams; result: SecretsInfo };
  /** The plugins that come with agentloft and are not approved yet. Requires `plugin.read`. */
  "plugin.bundled": { params: PluginBundledParams; result: PluginBundledResult };
  /** A token for the bytes of one of a plugin's pictures, checked again as they are sent. Requires `plugin.read`. */
  "plugin.picture": { params: PluginPictureParams; result: PluginPictureResult };
  /** Stage a plugin from a folder on this machine (the trusted device and the local shell only). Requires `plugin.link`. */
  "plugin.link": { params: PluginLinkParams; result: Staged };
  /** Fetch and check a plugin from git or the index, ready for approval; installs nothing. Requires `plugin.install`. */
  "plugin.stage": { params: PluginStageParams; result: Staged };
  /** Read a stage back (the desktop words its own dialog from it). Requires `plugin.read`. */
  "plugin.staged": { params: PluginStagedParams; result: Staged };
  /** Install or update a staged plugin, as the person approved it. Requires `plugin.install`. */
  "plugin.approve": { params: PluginApproveParams; result: PluginApproveResult };
  /** Drop a stage. Requires `plugin.install`. */
  "plugin.discard": { params: PluginStagedParams; result: Empty };
  /** Turn a plugin on or off in a project, or in every current project. Requires `plugin.manage`. */
  "plugin.enable": { params: PluginEnableParams; result: Empty };
  /** Put a plugin's panel back in a project; where it is, when it is there. Requires `plugin.manage`. */
  "plugin.panel.open": { params: PluginPanelOpenParams; result: PluginPanelOpenResult };
  /** Let a project's guests see a guest-aware plugin, or stop them. Requires `plugin.manage`. */
  "plugin.visibility": { params: PluginVisibilityParams; result: Empty };
  /** Pick which plugin provides a service in a project. Requires `plugin.manage`. */
  "plugin.pick": { params: PluginPickParams; result: Empty };
  /** Uninstall a plugin; its data and sign-ins stay unless asked. Requires `plugin.manage`. */
  "plugin.uninstall": { params: PluginUninstallParams; result: Empty };
  /** Restart a plugin's backend (a linked plugin re-reads its folder). Requires `plugin.manage`. */
  "plugin.restart": { params: PluginProjectParams; result: Empty };
  /** A plugin's backends: state, holds, restarts. Requires `plugin.read`. */
  "plugin.status": { params: PluginParams; result: PluginStatusResult };
  /** The tail of a plugin's log. Requires `plugin.read`. */
  "plugin.log": { params: PluginLogParams; result: PluginLogResult };
  /** A plugin's settings: its fields and values. Requires `plugin.read`. */
  "plugin.settings.get": { params: PluginProjectParams; result: PluginSettingsGetResult };
  /** Set one of a plugin's settings (not one that grants). Requires `plugin.manage`. */
  "plugin.settings.set": { params: PluginSettingsSetParams; result: Empty };
  /** Save a folder, program or host setting: a grant, in plain words first. Requires `plugin.install`. */
  "plugin.settings.grant": { params: PluginSettingsGrantParams; result: PluginSettingsGrantResult };
  /** Run a plugin's "it works" check. Requires `plugin.manage`. */
  "plugin.check": { params: PluginProjectParams; result: PluginCheckResult };
  /** Run one of a plugin's setup steps (its button). Requires `plugin.manage`. */
  "plugin.setup": { params: PluginSetupParams; result: Empty };
  /** The plugin index (Discover); entries this daemon cannot run are hidden. Requires `plugin.read`. */
  "plugin.index.list": { params: PluginIndexListParams; result: PluginIndexListResult };
  /** Attach this connection to a placement: an instance, the URL its frame loads and the nonce of its first message. Requires `view.use`. */
  "view.attach": { params: ViewAttachParams; result: ViewAttachResult };
  /** End this connection's instance of a placement. Requires `view.use`. */
  "view.detach": { params: ViewInstanceParams; result: Empty };
  /** The instance's frame loaded a second page (it navigated itself): the instance ends. Requires `view.use`. */
  "view.left": { params: ViewInstanceParams; result: Empty };
  /** The instance became visible or hidden in this client. Requires `view.use`. */
  "view.shown": { params: ViewShownParams; result: Empty };
  /** A page's message to its backend; answered when the backend's handler returns. Requires `view.use`. */
  "view.post": { params: ViewPostParams; result: Empty };
  /** The page has unsaved changes in this client (core asks before closing it). Requires `view.use`. */
  "view.dirty": { params: ViewDirtyParams; result: Empty };
  /** A page asks for a link or the clipboard; needs a gesture within 2 s, else the one-click notice. Requires `view.use`. */
  "view.act": { params: ViewActParams; result: Empty };
  /** The person's answer to closing a view with unsaved changes. Requires `view.use`. */
  "view.answerClose": { params: ViewAnswerCloseParams; result: Empty };
  /** The person's answer to `trash.ask`, from the client that was asked. Requires `file.use`. */
  "trash.answer": { params: TrashAnswerParams; result: Empty };
  /** Close a view's placement (a person's ✕). Requires `layout.edit`. */
  "view.close": { params: ViewCloseParams; result: Empty };
  /** Press a plugin's action on a target; accepted only for a button the daemon shows this client. Requires `action.use`. */
  "action.press": { params: ActionPressParams; result: Empty };
  /** Run a plugin's command (`aloft <name>`); answered when it ends (30 s). Requires `command.run`. */
  "command.run": { params: CommandRunParams; result: CommandRunResult };
  /** Abort one of this connection's command runs (Ctrl+C). Requires `command.run`. */
  "command.abort": { params: CommandAbortParams; result: Empty };
  /** The plugin commands installed. Requires `command.run`. */
  "command.list": { params: Empty; result: CommandListResult };
  /** Set one of the plugin's actions' state, on one target or every one. Requires `plugin.self`. */
  "host.actions.update": { params: HostActionsUpdateParams; result: Empty };
  /** Watch the targets where one of the plugin's actions shows; the first signal is the snapshot. Requires `plugin.self`. */
  "host.actions.watch": { params: HostActionsWatchParams; result: SubResult };
  /** Place one of the plugin's views; refused at once on a cap. Requires `plugin.self`. */
  "host.views.open": { params: HostViewsOpenParams; result: HostViewsOpenResult };
  /** Close one of the plugin's placements. Requires `plugin.self`. */
  "host.views.close": { params: HostPlacementParams; result: Empty };
  /** Bring one of the plugin's overlays to the top of its stack. Requires `plugin.self`. */
  "host.views.raise": { params: HostPlacementParams; result: Empty };
  /** Show and focus a placement in one client, in answer to a gesture there. Requires `plugin.self`. */
  "host.views.reveal": { params: HostViewsRevealParams; result: Empty };
  /** Set a placement's title, badge, meta line or send default. Requires `plugin.self`. */
  "host.views.set": { params: HostViewsSetParams; result: Empty };
  /** The plugin's placements. Requires `plugin.self`. */
  "host.views.list": { params: HostViewsListParams; result: HostViewsListResult };
  /** A message to one instance of one of the plugin's views. Requires `plugin.self`. */
  "host.views.post": { params: HostViewsPostParams; result: Empty };
  /** Watch the instances of the plugin's views (who, shown): a snapshot of every ViewInstanceInfo first, then again after each change. Requires `plugin.self`. */
  "host.views.watch": { params: HostViewsWatchParams; result: SubResult };
  /** Open a terminal in a project for the plugin (it runs as the person). Requires `host.terminals.open`. */
  "host.terminals.open": { params: HostTerminalsOpenParams; result: HostTerminalsOpenResult };
  /** Close a terminal the plugin opened (never a typed one). Requires `host.terminals.open`. */
  "host.terminals.close": { params: HostTerminalParams; result: Empty };
  /** The project's terminals: names and states, never content. Requires `host.terminals.read`. */
  "host.terminals.list": { params: HostTerminalsListParams; result: HostTerminalsListResult };
  /** Watch the project's terminals (names and states); the first signal is the snapshot. Requires `host.terminals.read`. */
  "host.terminals.watch": { params: HostTerminalsListParams; result: SubResult };
  /** Bring a terminal to the front in one client, in answer to an owner's gesture there. Requires `host.terminals.reveal`. */
  "host.terminals.reveal": { params: HostTerminalsRevealParams; result: Empty };
  /** The agents that can be started, as the + menu lists them. Requires `host.agents.read`. */
  "host.agents.kinds": { params: Empty; result: AgentsListResult };
  /** The agents running in the projects the plugin reaches, with their status. Requires `host.agents.read`. */
  "host.agents.list": { params: HostAgentsListParams; result: HostAgentsListResult };
  /** Watch the agents running in the projects the plugin reaches; the first signal is the snapshot. Requires `host.agents.read`. */
  "host.agents.watch": { params: HostAgentsListParams; result: SubResult };
  /** Start an agent in a project, as the person would from the + menu. Requires `host.agents.open`. */
  "host.agents.open": { params: HostAgentsOpenParams; result: HostTerminalsOpenResult };
  /** Send text to an agent through the send gate; the outcome comes back as a `sendOutcome` call. Requires `host.agents.send`. */
  "host.agents.send": { params: HostAgentsSendParams; result: AgentsSendResult };
  /** Take back one of the plugin's queued sends: it is dropped, `cancelled`. Requires `host.agents.send`. */
  "host.agents.cancel": { params: HostAgentsCancelParams; result: Empty };
  /** An agent's latest reply, from its adapter. Requires `host.agents.read`. */
  "host.agents.latestReply": { params: HostAgentsLatestReplyParams; result: HostAgentsLatestReplyResult };
  /** Make a room in a project. Nobody is in it yet. Requires `host.rooms`. */
  "host.rooms.create": { params: HostRoomsCreateParams; result: HostRoomsCreateResult };
  /** The plugin's own rooms, ended ones included. Requires `host.rooms`. */
  "host.rooms.list": { params: HostRoomsListParams; result: HostRoomsListResult };
  /** Start an agent as a member of a room. Also needs `agents.open`. Requires `host.rooms`. */
  "host.rooms.open": { params: HostRoomsOpenParams; result: HostTerminalsOpenResult };
  /** Take a member the plugin opened out of its room. Requires `host.rooms`. */
  "host.rooms.remove": { params: HostRoomsRemoveParams; result: HostRoomsRemoveResult };
  /** An invite for an agent that runs already: it joins by itself. Requires `host.rooms`. */
  "host.rooms.invite": { params: HostRoomsInviteParams; result: HostRoomsInviteResult };
  /** Send a message as the plugin. Requires `host.rooms`. */
  "host.rooms.send": { params: HostRoomsSendParams; result: RoomSendResult };
  /** A room's messages, oldest first, at most 100 a call. Requires `host.rooms`. */
  "host.rooms.log": { params: RoomMessagesParams; result: RoomMessagesResult };
  /** Every document of a room. Requires `host.rooms`. */
  "host.rooms.docs": { params: RoomParams; result: RoomDocsResult };
  /** One document of a room. Requires `host.rooms`. */
  "host.rooms.doc": { params: RoomDocParams; result: RoomDocResult };
  /** Write a shared document of a room. Requires `host.rooms`. */
  "host.rooms.putDoc": { params: HostRoomsPutDocParams; result: Empty };
  /** End a room. It can still be read. Requires `host.rooms`. */
  "host.rooms.end": { params: RoomParams; result: Empty };
  /** Delete an ended room with its messages and documents. Requires `host.rooms`. */
  "host.rooms.delete": { params: RoomParams; result: Empty };
  /** Open an http(s) address in the person's browser, on one client. Requires `links.open`. */
  "host.links.open": { params: HostLinksOpenParams; result: Empty };
  /** The backend's first call: who it is and where. Requires `plugin.self`. */
  "host.ready": { params: HostReadyParams; result: HostReadyResult };
  /** Answer a call the daemon made (`plugin.call`). Requires `plugin.self`. */
  "host.reply": { params: HostReplyParams; result: Empty };
  /** Give up one of the backend's own waiting requests (it answers `cancelled`). Requires `plugin.self`. */
  "host.cancel": { params: HostCancelParams; result: Empty };
  /** Keep the backend running until released (8 a plugin). Requires `plugin.self`. */
  "host.hold": { params: HostHoldParams; result: HostHoldResult };
  /** Release a hold. Requires `plugin.self`. */
  "host.release": { params: HostReleaseParams; result: Empty };
  /** End a watch. Requires `plugin.self`. */
  "host.unwatch": { params: HostUnwatchParams; result: Empty };
  /** Keep a timer: the daemon starts the backend when it is due (16 a plugin). Requires `plugin.self`. */
  "host.timers.every": { params: HostTimersEveryParams; result: Empty };
  /** Drop a kept timer. Requires `plugin.self`. */
  "host.timers.cancel": { params: HostTimersCancelParams; result: Empty };
  /** The projects the plugin is on in. Requires `plugin.self`. */
  "host.projects.list": { params: Empty; result: HostProjectsListResult };
  /** Watch the projects the plugin is on in; the first signal is the snapshot. Requires `plugin.self`. */
  "host.projects.watch": { params: Empty; result: SubResult };
  /** Call the project's provider of a service the plugin uses. Requires `plugin.self`. */
  "host.services.call": { params: HostServicesCallParams; result: HostServicesCallResult };
  /** Which plugin provides a service in the project, if any. Requires `plugin.self`. */
  "host.services.available": { params: HostServiceParams; result: HostServicesAvailableResult };
  /** Every provider of a service the plugin collects, in the project. Requires `plugin.self`. */
  "host.services.collect": { params: HostServiceParams; result: HostServicesCollectResult };
  /** A provider's event to the running users of its service (50 a second). Requires `plugin.self`. */
  "host.services.emit": { params: HostServicesEmitParams; result: Empty };
  /** Watch a service's availability and pick; the first signal is the snapshot. Requires `plugin.self`. */
  "host.services.watch": { params: HostServiceParams; result: SubResult };
  /** Start a program from the plugin's run list, with byte streams. Requires `process.spawn`. */
  "host.processes.spawn": { params: HostProcessesSpawnParams; result: HostProcessesSpawnResult };
  /** Run a program from the plugin's run list to its end, output capped. Requires `process.spawn`. */
  "host.processes.exec": { params: HostProcessesExecParams; result: HostProcessesExecResult };
  /** Signal one of the plugin's programs (its group). Requires `plugin.self`. */
  "host.processes.kill": { params: HostProcessesKillParams; result: Empty };
  /** Where a program of the plugin's run list is found, if anywhere. Requires `plugin.self`. */
  "host.processes.which": { params: HostProcessesWhichParams; result: HostProcessesWhichResult };
  /** Read a stored value. Requires `plugin.self`. */
  "host.storage.get": { params: HostStorageKeyParams; result: HostStorageGetResult };
  /** Store a value (1 MiB a value, 1,000 keys a store). Requires `plugin.self`. */
  "host.storage.set": { params: HostStorageSetParams; result: RevisionResult };
  /** Delete a stored value. Requires `plugin.self`. */
  "host.storage.delete": { params: HostStorageDeleteParams; result: Empty };
  /** List stored keys, a page at a time. Requires `plugin.self`. */
  "host.storage.list": { params: HostStorageListParams; result: HostStorageListResult };
  /** Watch stored keys (keys and revisions, never values); the first signal is the snapshot. Requires `plugin.self`. */
  "host.storage.watch": { params: HostStorageWatchParams; result: SubResult };
  /** Read one of the plugin's secrets. Requires `plugin.self`. */
  "host.secrets.get": { params: HostSecretKeyParams; result: HostSecretValueResult };
  /** Keep one of the plugin's secrets. Requires `plugin.self`. */
  "host.secrets.set": { params: HostSecretsSetParams; result: Empty };
  /** Forget one of the plugin's secrets. Requires `plugin.self`. */
  "host.secrets.delete": { params: HostSecretKeyParams; result: Empty };
  /** The plugin's settings, merged for a project. Requires `plugin.self`. */
  "host.settings.get": { params: HostProjectParams; result: HostSettingsGetResult };
  /** One secret setting's value. Requires `plugin.self`. */
  "host.settings.secret": { params: HostSecretKeyParams; result: HostSecretValueResult };
  /** Watch the plugin's settings; the first signal is the snapshot. Requires `plugin.self`. */
  "host.settings.watch": { params: HostProjectParams; result: SubResult };
  /** Show a notice in the owner's clients (6 a minute). Requires `notify`. */
  "host.notify": { params: HostNotifyParams; result: Empty };
  /** Give one window a file as a download, or a folder as a .zip: at once after a click there, else the person is asked. Requires `transfers.offer`. */
  "host.transfers.offer": { params: HostFilesShowParams; result: Empty };
  /** Read a file under a granted folder. Requires `files.read`. */
  "host.files.read": { params: HostFilesReadParams; result: HostFilesReadResult };
  /** Write a file under a granted folder (its parents made). Requires `files.write`. */
  "host.files.write": { params: HostFilesWriteParams; result: RevisionResult };
  /** List a folder under a granted folder, a page at a time. Requires `files.read`. */
  "host.files.list": { params: HostFilesListParams; result: HostFilesListResult };
  /** A file's kind, size, time and revision. Requires `files.read`. */
  "host.files.stat": { params: HostFilesPathParams; result: HostFilesStatResult };
  /** Watch one folder (not its subfolders); the first signal is `ready`. Requires `files.read`. */
  "host.files.watch": { params: HostFilesPathParams; result: SubResult };
  /** Remove a file or an empty folder. Requires `files.write`. */
  "host.files.remove": { params: HostFilesPathParams; result: Empty };
  /** Rename within one granted folder; never overwrites. Requires `files.write`. */
  "host.files.rename": { params: HostFilesRenameParams; result: Empty };
  /** Find files under a granted folder by the words in their paths; `.git` never. Requires `files.read`. */
  "host.files.search": { params: HostFilesSearchParams; result: HostFilesSearchResult };
  /** Make a folder (its parents too); never one that is there. Requires `files.write`. */
  "host.files.makeFolder": { params: HostFilesPathParams; result: Empty };
  /** Move a file or a folder to the Trash, once the person said yes in agentloft's own dialog. Requires `files.write`. */
  "host.files.trash": { params: HostFilesTrashParams; result: HostFilesTrashResult };
  /** Open a file by the person's rules, in one window: one file for one click there. Requires `host.files.open`. */
  "host.files.open": { params: HostFilesOpenParams; result: Empty };
  /** Ask the person what opens a file, in one window, after a click there. Requires `host.files.open`. */
  "host.files.openWith": { params: HostFilesShowParams; result: Empty };
  /** Open a file the plugin itself keeps, by the person's rules, in one window: one file for one click there. Requires `plugin.self`. */
  "host.files.openOwn": { params: HostFilesOpenOwnParams; result: Empty };
  /** Give the person a copy of a file the plugin itself keeps, as a download, in one window, after a click there. Requires `plugin.self`. */
  "host.files.saveOwn": { params: HostFilesSaveOwnParams; result: Empty };
  /** Say that a file the plugin itself keeps has other content now, or is gone: windows that show it read it again. Requires `plugin.self`. */
  "host.files.ownChanged": { params: HostFilesOwnChangedParams; result: Empty };
  /** Show a file or a folder in Finder or the file manager, after a click in a window of the desktop app here. Requires `host.files.open`. */
  "host.files.reveal": { params: HostFilesShowParams; result: Empty };
  /** Show Settings › Files in one window, after a click there: what opens which file is the person's to choose. Requires `host.files.open`. */
  "host.files.showTypes": { params: HostFilesShowTypesParams; result: Empty };
  /** Read a file outside the plugin's folders, under core's outside-file rule (16 MiB). Requires `files.outside`. */
  "host.files.readOutside": { params: HostFilesReadOutsideParams; result: HostFilesReadResult };
  /** GET a public address through the daemon (16 MiB, 30 s). Requires `net.public`. */
  "host.net.fetchPublic": { params: HostNetFetchPublicParams; result: HostNetFetchPublicResult };
  /** Ask the server whose address the person saved in a setting, through the daemon (16 MiB, 2 min). Requires `net.server`. */
  "host.net.server": { params: HostNetServerParams; result: HostNetFetchPublicResult };
  /** Sign the person in at a provider (in their browser, 5 min); the daemon keeps the refresh token. Requires `oauth.signIn`. */
  "host.oauth.authorize": { params: HostOAuthAuthorizeParams; result: OAuthToken };
  /** A fresh access token for a grant. Requires `plugin.self`. */
  "host.oauth.refresh": { params: HostOAuthGrantParams; result: OAuthToken };
  /** Forget a grant here. Requires `plugin.self`. */
  "host.oauth.forget": { params: HostOAuthGrantParams; result: Empty };
  /** Keep bytes as a blob (64 MiB, 1 h). Requires `plugin.self`. */
  "host.blobs.put": { params: HostBlobsPutParams; result: BlobRef };
  /** Read a blob the plugin may read, as a stream. Requires `plugin.self`. */
  "host.blobs.get": { params: HostBlobsGetParams; result: HostBlobsGetResult };
};

export type Events = {
  /** A project was added or changed. Requires `project.read`. */
  "project.changed": ProjectInfo;
  /** A project was removed. Requires `project.manage`. */
  "project.removed": ProjectRemovedData;
  /** A project's layout or its list of terminals changed: opened, closed, moved, renamed. Requires `project.read`. */
  "layout.changed": LayoutChangedData;
  /** A terminal's title, frame, state or run changed, its end included; sent to every client that may see it. Requires `terminal.read`. */
  "terminal.changed": TabInfo;
  /** A terminal's size or size owner changed; in order with its output frames. Requires `terminal.read`. */
  "terminal.size": TerminalSizeData;
  /** A setting changed; carries every setting. Requires `settings.read`. */
  "settings.changed": Settings;
  /** The network settings, or what the daemon listens on, changed. Requires `settings.read`. */
  "network.changed": NetworkInfo;
  /** Devices, guests or invites changed, or one came online or went offline. Requires `access.read`. */
  "access.changed": AccessInfo;
  /** A frame's button was pressed, or its program ended: sent to whoever set it or opened it. Requires `frame.edit`. */
  "frame.event": FrameEventData;
  /** A page opened, went to another address, or loads again. Requires `project.read`. */
  "browser.changed": PageChangedData;
  /** A page closed. Requires `project.read`. */
  "browser.closed": PageClosedData;
  /** A room was made, or its members, messages, documents or pause changed. Requires `room.read`. */
  "room.changed": RoomChangedData;
  /** A room was deleted. Requires `room.read`. */
  "room.deleted": RoomDeletedData;
  /** A file opened, or its pane shows another file, opener or line, or is kept. Requires `project.read`. */
  "files.pane": FilePaneData;
  /** A file's pane closed. Requires `project.read`. */
  "files.closed": FileClosedData;
  /** An open file changed on disk, went away or came back: at most twice a second a file, and once for each save that changed it. Only for a file a window has read since the daemon started. Requires `file.use`. */
  "files.changed": FileChangedData;
  /** How a download of this connection goes: when it starts, twice a second, and how it ended. Requires `file.use`. */
  "files.download.progress": DownloadData;
  /** How a copy of this connection goes: twice a second, and how it ended. Requires `file.use`. */
  "files.copy.progress": CopyData;
  /** The agents an entry can start changed: the whole list. The owner's. Requires `settings.read`. */
  "agents.changed": AgentsListResult;
  /** What became of the person's send: to the connection that sent it only. Requires `agents.send`. */
  "agents.outcome": AgentsOutcomeData;
  /** A plugin's action, its targets or its state changed. Requires `plugin.read`. */
  "action.changed": ActionInfo;
  /** A placement was opened or changed (never its params). Requires `view.use`. */
  "view.changed": ViewChangedData;
  /** A placement was closed. Requires `view.use`. */
  "view.removed": ViewRemovedData;
  /** A backend's message to one instance of its view. Requires `view.use`. */
  "view.message": ViewMessageData;
  /** Ask this client whether to close a view it marks changed. Requires `view.use`. */
  "view.askClose": ViewAskCloseData;
  /** A close question this client was asked has ended (answered in any window, timed out, or its close cancelled): its dialog goes away. Requires `view.use`. */
  "view.askEnded": ViewAskCloseData;
  /** A plugin wants a file or a folder in the Trash: ask the person in this client. Requires `connected`. */
  "trash.ask": TrashAskData;
  /** A question this client was asked about the Trash has ended without its answer: its dialog goes away. Requires `connected`. */
  "trash.askEnded": TrashAskEndedData;
  /** Do something in this client for a plugin (a link, the clipboard, focus). Requires `connected`. */
  "client.effect": ClientEffectData;
  /** A plugin's notice, in this client. Requires `connected`. */
  "notice.show": NoticeShowData;
  /** A plugin was installed or changed. Requires `plugin.read`. */
  "plugin.changed": PluginChangedData;
  /** A plugin was uninstalled. Requires `plugin.read`. */
  "plugin.removed": PluginRemovedData;
  /** The secret store opened, locked or moved. Requires `plugin.read`. */
  "secrets.changed": SecretsInfo;
  /** One of a plugin's backends changed state. Requires `plugin.read`. */
  "plugin.host": HostChangedData;
  /** The daemon calls a plugin's backend (directed to that backend only). Requires `plugin.self`. */
  "plugin.call": PluginCallData;
};
