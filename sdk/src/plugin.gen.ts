// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.
// Do not edit: change protocol/src and regenerate. A plugin's backend speaks this over its link.

export const PROTOCOL_VERSION = 4;
/** The largest `data` a view message carries, serialised. */
export const MAX_PLUGIN_MESSAGE = 1048576;

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ProjectId = string;

export type TerminalId = number;

export type Empty = Record<symbol, never>;

export type PingParams = Record<symbol, never>;

export type PingResult = { protocol: number, };

export type Launch = { "kind": "shell" } | { "kind": "command", argv: Array<string>, } | { "kind": "line", line: string, } | { "kind": "agent", agent: AgentId, model?: string, effort?: string, };

export type Zone = "left" | "right" | "bottom";

export type AgentsListResult = { agents: Array<AgentInfo>, 
/**
 * The person answered "Not now" to the question which agents they want on this computer. An install takes it back.
 */
notNow?: boolean, };

export type CoreIcon = "check" | "play" | "refresh" | "external" | "pen" | "search" | "trash" | "info" | "bubble" | "files" | "filePlus" | "folderPlus" | "eye" | "list" | "gear" | "spark" | "term" | "mail";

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

export type RoomSent = "sent" | "held" | "full";

export type RoomSentTo = { name: string, sent: RoomSent, };

export type RoomSendResult = { to: Array<RoomSentTo>, };

export type FilePlace = "tab" | "overlay";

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

export type AgentStatus = "starting" | "busy" | "waiting" | "needsYou" | "exited" | "unknown";

export type SessionId = string;

export type SendId = string;

export type SendOutcomeKind = "delivered" | "dropped" | "refused";

export type SendRefusal = "notAnAgent" | "prefix" | "control" | "limited";

export type DropReason = "closed" | "cleared" | "cancelled" | "adapterOff" | "senderGone";

export type SendReason = SendRefusal | DropReason;

export type AgentsSendResult = { send: SendId, };

export type PluginId = string;

export type PlacementId = number;

export type RoomId = number;

export type InstanceId = number;

export type CallId = number;

export type SubId = number;

export type StreamId = number;

export type ChildId = number;

export type HoldId = number;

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

export type HostActionsUpdateParams = { action: string, 
/**
 * Absent: the state on every target.
 */
target?: ActionTarget, state: ActionState, project?: ProjectId, };

export type HostActionsWatchParams = { action: string, };

export type SubResult = { sub: SubId, };

export type SendTo = { 
/**
 * The line the button's direct press types after the text, before its Enter (shown whole beside the button): one
 * line of at most 100 characters, no control or format character, no `@`, not starting with a space or a refused
 * sign. A press types exactly this line, or none when it is absent.
 */
typed?: string, } & ({ "terminal": TerminalId } | { "newTab": { agent: string, model?: string, } });

export type NoticeLevel = "info" | "warn" | "error";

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

export type HostMethods = {
  /** Liveness check; answers the daemon's protocol version. */
  "system.ping": { params: PingParams; result: PingResult };
  /** Set one of the plugin's actions' state, on one target or every one. */
  "host.actions.update": { params: HostActionsUpdateParams; result: Empty };
  /** Watch the targets where one of the plugin's actions shows; the first signal is the snapshot. */
  "host.actions.watch": { params: HostActionsWatchParams; result: SubResult };
  /** Place one of the plugin's views; refused at once on a cap. */
  "host.views.open": { params: HostViewsOpenParams; result: HostViewsOpenResult };
  /** Close one of the plugin's placements. */
  "host.views.close": { params: HostPlacementParams; result: Empty };
  /** Bring one of the plugin's overlays to the top of its stack. */
  "host.views.raise": { params: HostPlacementParams; result: Empty };
  /** Show and focus a placement in one client, in answer to a gesture there. */
  "host.views.reveal": { params: HostViewsRevealParams; result: Empty };
  /** Set a placement's title, badge, meta line or send default. */
  "host.views.set": { params: HostViewsSetParams; result: Empty };
  /** The plugin's placements. */
  "host.views.list": { params: HostViewsListParams; result: HostViewsListResult };
  /** A message to one instance of one of the plugin's views. */
  "host.views.post": { params: HostViewsPostParams; result: Empty };
  /** Watch the instances of the plugin's views (who, shown): a snapshot of every ViewInstanceInfo first, then again after each change. */
  "host.views.watch": { params: HostViewsWatchParams; result: SubResult };
  /** Open a terminal in a project for the plugin (it runs as the person). */
  "host.terminals.open": { params: HostTerminalsOpenParams; result: HostTerminalsOpenResult };
  /** Close a terminal the plugin opened (never a typed one). */
  "host.terminals.close": { params: HostTerminalParams; result: Empty };
  /** The project's terminals: names and states, never content. */
  "host.terminals.list": { params: HostTerminalsListParams; result: HostTerminalsListResult };
  /** Watch the project's terminals (names and states); the first signal is the snapshot. */
  "host.terminals.watch": { params: HostTerminalsListParams; result: SubResult };
  /** Bring a terminal to the front in one client, in answer to an owner's gesture there. */
  "host.terminals.reveal": { params: HostTerminalsRevealParams; result: Empty };
  /** The agents that can be started, as the + menu lists them. */
  "host.agents.kinds": { params: Empty; result: AgentsListResult };
  /** The agents running in the projects the plugin reaches, with their status. */
  "host.agents.list": { params: HostAgentsListParams; result: HostAgentsListResult };
  /** Watch the agents running in the projects the plugin reaches; the first signal is the snapshot. */
  "host.agents.watch": { params: HostAgentsListParams; result: SubResult };
  /** Start an agent in a project, as the person would from the + menu. */
  "host.agents.open": { params: HostAgentsOpenParams; result: HostTerminalsOpenResult };
  /** Send text to an agent through the send gate; the outcome comes back as a `sendOutcome` call. */
  "host.agents.send": { params: HostAgentsSendParams; result: AgentsSendResult };
  /** Take back one of the plugin's queued sends: it is dropped, `cancelled`. */
  "host.agents.cancel": { params: HostAgentsCancelParams; result: Empty };
  /** An agent's latest reply, from its adapter. */
  "host.agents.latestReply": { params: HostAgentsLatestReplyParams; result: HostAgentsLatestReplyResult };
  /** Make a room in a project. Nobody is in it yet. */
  "host.rooms.create": { params: HostRoomsCreateParams; result: HostRoomsCreateResult };
  /** The plugin's own rooms, ended ones included. */
  "host.rooms.list": { params: HostRoomsListParams; result: HostRoomsListResult };
  /** Start an agent as a member of a room. Also needs `agents.open`. */
  "host.rooms.open": { params: HostRoomsOpenParams; result: HostTerminalsOpenResult };
  /** Take a member the plugin opened out of its room. */
  "host.rooms.remove": { params: HostRoomsRemoveParams; result: HostRoomsRemoveResult };
  /** An invite for an agent that runs already: it joins by itself. */
  "host.rooms.invite": { params: HostRoomsInviteParams; result: HostRoomsInviteResult };
  /** Send a message as the plugin. */
  "host.rooms.send": { params: HostRoomsSendParams; result: RoomSendResult };
  /** A room's messages, oldest first, at most 100 a call. */
  "host.rooms.log": { params: RoomMessagesParams; result: RoomMessagesResult };
  /** Every document of a room. */
  "host.rooms.docs": { params: RoomParams; result: RoomDocsResult };
  /** One document of a room. */
  "host.rooms.doc": { params: RoomDocParams; result: RoomDocResult };
  /** Write a shared document of a room. */
  "host.rooms.putDoc": { params: HostRoomsPutDocParams; result: Empty };
  /** End a room. It can still be read. */
  "host.rooms.end": { params: RoomParams; result: Empty };
  /** Delete an ended room with its messages and documents. */
  "host.rooms.delete": { params: RoomParams; result: Empty };
  /** Open an http(s) address in the person's browser, on one client. */
  "host.links.open": { params: HostLinksOpenParams; result: Empty };
  /** The backend's first call: who it is and where. */
  "host.ready": { params: HostReadyParams; result: HostReadyResult };
  /** Answer a call the daemon made (`plugin.call`). */
  "host.reply": { params: HostReplyParams; result: Empty };
  /** Give up one of the backend's own waiting requests (it answers `cancelled`). */
  "host.cancel": { params: HostCancelParams; result: Empty };
  /** Keep the backend running until released (8 a plugin). */
  "host.hold": { params: HostHoldParams; result: HostHoldResult };
  /** Release a hold. */
  "host.release": { params: HostReleaseParams; result: Empty };
  /** End a watch. */
  "host.unwatch": { params: HostUnwatchParams; result: Empty };
  /** Keep a timer: the daemon starts the backend when it is due (16 a plugin). */
  "host.timers.every": { params: HostTimersEveryParams; result: Empty };
  /** Drop a kept timer. */
  "host.timers.cancel": { params: HostTimersCancelParams; result: Empty };
  /** The projects the plugin is on in. */
  "host.projects.list": { params: Empty; result: HostProjectsListResult };
  /** Watch the projects the plugin is on in; the first signal is the snapshot. */
  "host.projects.watch": { params: Empty; result: SubResult };
  /** Call the project's provider of a service the plugin uses. */
  "host.services.call": { params: HostServicesCallParams; result: HostServicesCallResult };
  /** Which plugin provides a service in the project, if any. */
  "host.services.available": { params: HostServiceParams; result: HostServicesAvailableResult };
  /** Every provider of a service the plugin collects, in the project. */
  "host.services.collect": { params: HostServiceParams; result: HostServicesCollectResult };
  /** A provider's event to the running users of its service (50 a second). */
  "host.services.emit": { params: HostServicesEmitParams; result: Empty };
  /** Watch a service's availability and pick; the first signal is the snapshot. */
  "host.services.watch": { params: HostServiceParams; result: SubResult };
  /** Start a program from the plugin's run list, with byte streams. */
  "host.processes.spawn": { params: HostProcessesSpawnParams; result: HostProcessesSpawnResult };
  /** Run a program from the plugin's run list to its end, output capped. */
  "host.processes.exec": { params: HostProcessesExecParams; result: HostProcessesExecResult };
  /** Signal one of the plugin's programs (its group). */
  "host.processes.kill": { params: HostProcessesKillParams; result: Empty };
  /** Where a program of the plugin's run list is found, if anywhere. */
  "host.processes.which": { params: HostProcessesWhichParams; result: HostProcessesWhichResult };
  /** Read a stored value. */
  "host.storage.get": { params: HostStorageKeyParams; result: HostStorageGetResult };
  /** Store a value (1 MiB a value, 1,000 keys a store). */
  "host.storage.set": { params: HostStorageSetParams; result: RevisionResult };
  /** Delete a stored value. */
  "host.storage.delete": { params: HostStorageDeleteParams; result: Empty };
  /** List stored keys, a page at a time. */
  "host.storage.list": { params: HostStorageListParams; result: HostStorageListResult };
  /** Watch stored keys (keys and revisions, never values); the first signal is the snapshot. */
  "host.storage.watch": { params: HostStorageWatchParams; result: SubResult };
  /** Read one of the plugin's secrets. */
  "host.secrets.get": { params: HostSecretKeyParams; result: HostSecretValueResult };
  /** Keep one of the plugin's secrets. */
  "host.secrets.set": { params: HostSecretsSetParams; result: Empty };
  /** Forget one of the plugin's secrets. */
  "host.secrets.delete": { params: HostSecretKeyParams; result: Empty };
  /** The plugin's settings, merged for a project. */
  "host.settings.get": { params: HostProjectParams; result: HostSettingsGetResult };
  /** One secret setting's value. */
  "host.settings.secret": { params: HostSecretKeyParams; result: HostSecretValueResult };
  /** Watch the plugin's settings; the first signal is the snapshot. */
  "host.settings.watch": { params: HostProjectParams; result: SubResult };
  /** Show a notice in the owner's clients (6 a minute). */
  "host.notify": { params: HostNotifyParams; result: Empty };
  /** Give one window a file as a download, or a folder as a .zip: at once after a click there, else the person is asked. */
  "host.transfers.offer": { params: HostFilesShowParams; result: Empty };
  /** Read a file under a granted folder. */
  "host.files.read": { params: HostFilesReadParams; result: HostFilesReadResult };
  /** Write a file under a granted folder (its parents made). */
  "host.files.write": { params: HostFilesWriteParams; result: RevisionResult };
  /** List a folder under a granted folder, a page at a time. */
  "host.files.list": { params: HostFilesListParams; result: HostFilesListResult };
  /** A file's kind, size, time and revision. */
  "host.files.stat": { params: HostFilesPathParams; result: HostFilesStatResult };
  /** Watch one folder (not its subfolders); the first signal is `ready`. */
  "host.files.watch": { params: HostFilesPathParams; result: SubResult };
  /** Remove a file or an empty folder. */
  "host.files.remove": { params: HostFilesPathParams; result: Empty };
  /** Rename within one granted folder; never overwrites. */
  "host.files.rename": { params: HostFilesRenameParams; result: Empty };
  /** Find files under a granted folder by the words in their paths; `.git` never. */
  "host.files.search": { params: HostFilesSearchParams; result: HostFilesSearchResult };
  /** Make a folder (its parents too); never one that is there. */
  "host.files.makeFolder": { params: HostFilesPathParams; result: Empty };
  /** Move a file or a folder to the Trash, once the person said yes in agentloft's own dialog. */
  "host.files.trash": { params: HostFilesTrashParams; result: HostFilesTrashResult };
  /** Open a file by the person's rules, in one window: one file for one click there. */
  "host.files.open": { params: HostFilesOpenParams; result: Empty };
  /** Ask the person what opens a file, in one window, after a click there. */
  "host.files.openWith": { params: HostFilesShowParams; result: Empty };
  /** Open a file the plugin itself keeps, by the person's rules, in one window: one file for one click there. */
  "host.files.openOwn": { params: HostFilesOpenOwnParams; result: Empty };
  /** Give the person a copy of a file the plugin itself keeps, as a download, in one window, after a click there. */
  "host.files.saveOwn": { params: HostFilesSaveOwnParams; result: Empty };
  /** Say that a file the plugin itself keeps has other content now, or is gone: windows that show it read it again. */
  "host.files.ownChanged": { params: HostFilesOwnChangedParams; result: Empty };
  /** Show a file or a folder in Finder or the file manager, after a click in a window of the desktop app here. */
  "host.files.reveal": { params: HostFilesShowParams; result: Empty };
  /** Show Settings › Files in one window, after a click there: what opens which file is the person's to choose. */
  "host.files.showTypes": { params: HostFilesShowTypesParams; result: Empty };
  /** Read a file outside the plugin's folders, under core's outside-file rule (16 MiB). */
  "host.files.readOutside": { params: HostFilesReadOutsideParams; result: HostFilesReadResult };
  /** GET a public address through the daemon (16 MiB, 30 s). */
  "host.net.fetchPublic": { params: HostNetFetchPublicParams; result: HostNetFetchPublicResult };
  /** Ask the server whose address the person saved in a setting, through the daemon (16 MiB, 2 min). */
  "host.net.server": { params: HostNetServerParams; result: HostNetFetchPublicResult };
  /** Sign the person in at a provider (in their browser, 5 min); the daemon keeps the refresh token. */
  "host.oauth.authorize": { params: HostOAuthAuthorizeParams; result: OAuthToken };
  /** A fresh access token for a grant. */
  "host.oauth.refresh": { params: HostOAuthGrantParams; result: OAuthToken };
  /** Forget a grant here. */
  "host.oauth.forget": { params: HostOAuthGrantParams; result: Empty };
  /** Keep bytes as a blob (64 MiB, 1 h). */
  "host.blobs.put": { params: HostBlobsPutParams; result: BlobRef };
  /** Read a blob the plugin may read, as a stream. */
  "host.blobs.get": { params: HostBlobsGetParams; result: HostBlobsGetResult };
};

export type HostEvents = {
  /** The daemon calls a plugin's backend (directed to that backend only). */
  "plugin.call": PluginCallData;
};
