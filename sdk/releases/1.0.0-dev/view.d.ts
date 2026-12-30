// agentloft page module 1.0.0-dev: the types of "/sdk/1/view.js". Point that import at
// this file (tsconfig "paths") to type-check a plugin's pages; the daemon serves the module itself.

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

/** A key chord, by its place on the keyboard (`code`, e.g. `KeyD`) and its modifiers. */
export interface Chord {
    readonly code: string;
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly shift: boolean;
    readonly meta: boolean;
}
/** Who looks at this page. */
export interface PageFrom {
    /** The person (`owner`) or a guest. A guest's page never gets `params`. */
    readonly access: 'owner' | 'write' | 'read';
    /** This window's connection. */
    readonly client: number;
}
export interface ViewSize {
    readonly width: number;
    readonly height: number;
}
/**
 * Whether the plugin's backend is running. While it is `down` the page stays; posts are refused.
 * @open
 */
export type BackendState = 'up' | 'down';
/** The theme's colours, resolved (never `light-dark()`): the names of the `--al-*` variables `al.css` uses. */
export interface ThemeColors {
    readonly accent: string;
    readonly 'accent-fg': string;
    readonly 'accent-hover': string;
    readonly 'accent-soft': string;
    readonly bg: string;
    readonly 'bg-menu': string;
    readonly border: string;
    readonly 'border-strong': string;
    readonly fg: string;
    readonly 'fg-muted': string;
    readonly 'fg-subtle': string;
    readonly focus: string;
    readonly shadow: string;
    readonly 'status-busy': string;
    readonly 'status-exited': string;
    readonly 'status-needs-you': string;
    readonly 'status-starting': string;
    readonly 'status-unknown': string;
    readonly 'status-waiting': string;
    readonly 'surface-1': string;
    readonly 'surface-2': string;
    readonly 'surface-3': string;
    readonly 'term-bg': string;
    readonly 'term-blue': string;
    readonly 'term-dim': string;
    readonly 'term-fg': string;
    readonly 'term-green': string;
    readonly 'term-red': string;
    readonly 'term-yellow': string;
}
/** The terminal's font, so a code view matches the person's terminals. */
export interface MonoFont {
    readonly family: string;
    /** CSS pixels. */
    readonly size: number;
}
export interface ViewTheme {
    readonly name: string;
    readonly scheme: 'light' | 'dark';
    readonly colors: ThemeColors;
    readonly mono: MonoFont;
}
export interface RequestOptions extends CallOptions {
}
export interface SendToAgentOptions {
    /** At most 64 KiB of UTF-8 (`limited` past it). Without text, the backend's `onSendText` gives it. */
    readonly text?: string;
    /**
     * One line typed after the text, before its Enter, so the agent reads it as the person's own words about the text
     * (the person sees it in the popover before Send). Only with `text`. One line of at most 200 characters, with no
     * control or Unicode format character, no `@`, and not starting with a space, `/`, `!`, `#` or `&`:
     * `badParams` before the window sees it. The agent's adapter may refuse more starts: the send's outcome says so.
     */
    readonly typed?: string;
    /** The agent's terminal to pick first; the person may pick another. */
    readonly to?: number;
}
/**
 * A passage of a file's text. Lines are from 1; a column is the number of characters before it on its line, so the first
 * one is 0. The end is just after the last character.
 */
export interface FilePassage {
    readonly line: number;
    readonly column: number;
    readonly endLine: number;
    readonly endColumn: number;
    /** Its text, each line end as `\n`; of a longer one the first 4,000 characters. */
    readonly quote: string;
}
/** A note of the person's, for the page to mark. The page never has what they wrote in it. */
export interface FileNote extends FilePassage {
    /** The same for as long as the note exists. */
    readonly id: number;
    /** What the person knows it by, from 1: show it beside its line. 0: they are writing it now. */
    readonly number: number;
}
/** A passage of the text a page shows, when that is not a file. */
export interface TextPassage {
    /** How many characters of the page's text are before it, by the page's own count: notes are put in order by it. */
    readonly start: number;
    readonly end: number;
    /** Its text, each line end as `\n`; of a longer one the first 4,000 characters. */
    readonly quote: string;
}
/** A note of the person's on such a text, for the page to mark. The page never has what they wrote in it. */
export interface TextNote extends TextPassage {
    /** The same for as long as the note exists. */
    readonly id: number;
    /** What the person knows it by, from 1: show it beside its text. 0: they are writing it now. */
    readonly number: number;
}
/** Where something is in the page's own viewport, in CSS pixels. It may reach out of sight. */
export interface PageBox {
    readonly left: number;
    readonly top: number;
    readonly bottom: number;
}
/** What a page does for the person's notes on its file ({@link OpenFile.takeNotes}) or its item ({@link View.takeNotes}). */
export interface NoteTaker<N = FileNote> {
    /**
     * All the notes there are now, in place of those given before; `null`: the person writes none here, so mark nothing and
     * tell nothing. A note you have already stays where you moved it. Look for the text of a new one at its place, then
     * nearest to it: what you show may have changed since.
     */
    show(notes: readonly N[] | null): void;
    /** The person wants to see this note's text: scroll to it. */
    reveal(id: number): void;
}
/** What a page that takes notes tells the window. */
export interface NoteReports<P = FilePassage> extends Registration {
    /**
     * What the person has selected, and where it is; `null` when nothing is. While they write a note (`number` 0) it is that
     * note's passage. Tell it again when it moves, by a scroll too: core's own button and field stand beside it.
     */
    selected(passage: P | null, at?: PageBox): void;
    /** Where the notes are now that the text changed, or that a note's text is gone. The last call within 100 ms counts. */
    moved(notes: readonly (({
        readonly id: number;
    } & P) | {
        readonly id: number;
        readonly gone: true;
    })[]): void;
    /** The person pressed a note's number. */
    pressed(id: number): void;
}
/**
 * The one file a view with the host `file` was opened for. The window reads it for the page, so the plugin needs no
 * right to files. When the pane goes on to another file, the page is closed and a new one opens for that file.
 */
export interface OpenFile {
    /** Its name with the ending, without its folder. */
    readonly name: string;
    /** The line it was opened at, from 1; `undefined` when none was given. */
    readonly line: number | undefined;
    /** It cannot be changed here: the opener has no `write`, or the file itself is read-only. */
    readonly readOnly: boolean;
    /**
     * The file as text, read anew each time: without a byte order mark, and only the first 16 MiB. What the person typed
     * and is not saved yet comes instead of what is on disk, also to a page that is opened again. Rejects with `notText` as
     * the reason when it is not text, and `notFound` when it is gone (10 s by default, 60 s at most).
     */
    text(options?: CallOptions): Promise<string>;
    /** The file's bytes, read anew each time. Rejects with `tooBig` as the reason past 64 MiB. */
    bytes(options?: CallOptions): Promise<Uint8Array>;
    /** The person, or an agent, opened the same file at another line (`file.line` is already the new one). */
    onLine(handler: (line: number) => void): Registration;
    /**
     * The file has another text than the page was given last: it changed on disk while nothing here was unsaved, or the
     * person took the version on disk. Show it in place of the old one, and keep the caret where you can. Only after
     * `text()`; a page that does not listen keeps the older text, and what is typed over that becomes a conflict.
     */
    onChange(handler: (text: string) => void): Registration;
    /**
     * For a page that shows the file from `bytes()`: the file has other bytes on disk than those it was given, or it can be
     * read again. Read them anew; at most twice a second.
     */
    onBytesChange(handler: () => void): Registration;
    /**
     * The person changed the text: `text` is all of it. The window keeps it and saves it: 1 s after the last edit, when the
     * person leaves the page, and on Ctrl+S or Cmd+S, which never reach your page. Core's bar says how that goes, and asks
     * the person when the file changed on disk meanwhile. Call it on each edit; read `text()` first. The file's line ends
     * and its byte order mark stay as they were. Throws `refused` (`readOnly`) when `readOnly` is set, and `limited`
     * (`tooBig`) past 16 MiB; above 5 MiB the window keeps the text but cannot save it.
     */
    edited(text: string): void;
    /**
     * The page takes the person's notes on the file, which they write in core's own fields and send to an agent. It tells
     * what is selected and marks the notes; what they say, and sending them, stays with core. Notes are written only while
     * the file is in an overlay: elsewhere `show` is given `null`. `createEditor` does all of this by itself. Without it the
     * person can still say something about the whole file.
     */
    takeNotes(page: NoteTaker): NoteReports;
    /**
     * A picture that lies near the file, for an `<img>` by `URL.createObjectURL`: PNG, JPEG, GIF, WebP, AVIF or SVG, of at most
     * 20 MiB. `path` is from the file's folder, or from the project's with a `/` in front. agentloft finds it, and your plugin
     * needs no right for it. Rejects with `notFound` as the reason when there is none, and the same when it is no picture, too big
     * or not the project's to show. Many at once wait for each other, so it has 60 s by default, which is also the most.
     */
    picture(path: string, options?: CallOptions): Promise<Blob>;
    /**
     * Which of these files are there, in their order, so that a link to none can look different: paths as in `picture`, at most
     * 200 at once (`badParams` past it). A folder is no file, and one that may not be shown is not there. Ask about all the
     * links together: a page may ask ten times at once, and then twice a second (more of them wait).
     */
    hasFiles(paths: readonly string[], options?: CallOptions): Promise<boolean[]>;
    /**
     * Opens a file that this one links to (paths as in `picture`), in what the person has for its kind: your own plugin gets it
     * only for a kind its manifest names, never by `*`. An `http` or `https` address opens as a page of agentloft's Browser. Call
     * it right after the person's click, once for each click: where agentloft cannot tell that they clicked in your page, it asks
     * them first, and it rejects with `cancelled` when they say no (`limited` when it had to ask too often). A second question waits for
     * the answer to the first; a third takes its place, which is `cancelled` for the second. When the file is not there, agentloft
     * offers to make it if your opener has `write`; rejects with `notFound` when it stays so. A `#heading` is part of a name here: take
     * it off, the file opens at its top or at `line`.
     */
    openLink(path: string, options?: LinkOptions): Promise<void>;
    /**
     * Saves a picture that the person pasted or dropped into the folder `images` beside the file, and resolves to its path from the
     * file's folder (`images/shot.png`), for the link you write. For an opener with `write`, and a file of the project. PNG, JPEG,
     * GIF, WebP or AVIF by its bytes, at most 20 MiB. Of `name` the last part counts, with the ending of what the picture is; a name
     * that is taken gets a number. One picture goes with one act of the person's: for more, and where agentloft saw none, it asks
     * them first, and it rejects with `cancelled` when they say no. At most four at once (`limited` past it).
     */
    savePicture(bytes: Uint8Array, name: string): Promise<string>;
    /**
     * The person pressed Cmd+B where the app has that key too, for its left panel: it is bold while they type in a text and the
     * app's everywhere else. Return `true` when the page used it; else the app gets it. The newest handler is asked first, once
     * for a key held down. Only for a file that can be changed here, and never when the person gave the key to a command
     * themselves. Where the app leaves the key alone (Ctrl+B under its other schemes) it is not told here: it reaches your
     * page as any other does, so bind it in your editor as well.
     */
    onBold(handler: () => boolean): Registration;
    /**
     * What an earlier page of this very pane gave `keep`, `undefined` when none did: a page is loaded anew when the connection
     * comes back, and has no storage of its own. It lives in this window for as long as the pane shows this file.
     */
    readonly kept: Json | undefined;
    /** Keeps a small value for `kept`, such as how the file is shown: at most 1 KiB as JSON (`limited` past it). */
    keep(value: Json): void;
}
export interface LinkOptions {
    /** Shows the file at this line, from 1. */
    readonly line?: number;
    /** Beside this file, where a split can be; else in a tab like any other. */
    readonly split?: boolean;
}
/**
 * The page's side of its view. Read `host`, `size`, `params`, `from` and `theme` after `await view.ready`; posts
 * made before it are queued (256 messages or 4 MiB, then refused).
 */
export interface View {
    /** Resolves once the window has connected the page to its backend. */
    readonly ready: Promise<void>;
    readonly host: ViewHost;
    readonly size: ViewSize;
    /** What the opener passed, for the person's windows only; `undefined` for a guest (the backend tells the page what it needs). */
    readonly params: Json | undefined;
    readonly from: PageFrom;
    readonly theme: ViewTheme;
    readonly backend: BackendState;
    /** The file this view was opened for: `undefined` unless the host is `file`. Read it after `await view.ready`. */
    readonly file: OpenFile | undefined;
    /**
     * The page takes the person's notes on the item it shows: for a view whose manifest says `notes`, in a tab or an
     * overlay. They write them in core's own fields and send them to an agent, with the item's text from your backend
     * (`ctx.views.onItemText`). The page tells what is selected and marks the notes; what they say, and sending them, stays
     * with core. Everywhere else, and in a guest's window, `show` is given `null`. A page of plain HTML has
     * {@link takeTextNotes}, which does all of this.
     */
    takeNotes(page: NoteTaker<TextNote>): NoteReports<TextPassage>;
    /**
     * What this window calls `ctx.files.reveal` ("Reveal in Finder", "Show in file manager"), for your button or menu;
     * `undefined` where it cannot be done: in a web browser, and on another computer than the daemon's. Offer a download
     * there (`ctx.transfers.offer`).
     */
    readonly reveal: string | undefined;
    /**
     * Sends a message to the backend's `onMessage`; resolves once the daemon has delivered it, and rejects with the
     * daemon's refusal (the page gone, the backend down, a limit) or at its deadline (10 s by default, 60 s at most).
     * At most 1 MiB; a top-level key starting with `$` is refused.
     */
    post(message: Json, options?: RequestOptions): Promise<void>;
    /** Sends a message and waits for the backend handler's answer (10 s by default, 60 s at most). */
    request(message: Json, options?: RequestOptions): Promise<Json>;
    /** Messages the backend posts to this page. Messages that came before the first handler are given to it. */
    onMessage(handler: (message: Json) => void): Registration;
    /** The size changed, or the view moved to another host (`view.host` is already the new one). */
    onResize(handler: (size: ViewSize) => void): Registration;
    onTheme(handler: (theme: ViewTheme) => void): Registration;
    /** The backend went down or came back. */
    onBackend(handler: (state: BackendState) => void): Registration;
    /** The backend is back after it stopped: the page was not reloaded, its state is the page's own. */
    onReconnect(handler: () => void): Registration;
    /**
     * Which terminal's tab this window shows now: called once with the current one, then on every change. With several
     * terminals side by side it is the one the person chose last, also while they are in a panel or in your page; `null`
     * when no terminal of your view's own project is on show. Each window has its own answer. It needs the right
     * `terminals.read`: without it, and in a guest's window, the handler is never called.
     */
    onShownTab(handler: (terminal: TerminalId | null) => void): Registration;
    /** Unsaved work: closing the tab asks the person first. The page cannot stop the close. */
    setDirty(dirty: boolean): void;
    /** The chords the manifest declares for this view, while it has focus. */
    onKey(handler: (chord: Chord, event: KeyboardEvent) => void): Registration;
    /** Esc: return `true` when the page used it; otherwise an overlay closes. The newest handler is asked first. */
    onEscape(handler: () => boolean | void): Registration;
    /**
     * Opens an `http` or `https` page in the person's browser, or a mail to one address (`mailto:`) in their mail program, in
     * answer to their click (else they confirm it). Of a mail link the address alone goes along, no subject and no text.
     */
    openUrl(url: string): Promise<void>;
    /** Puts text on the clipboard, in answer to the person's click (else they confirm it). At most 1 MiB. */
    copy(text: string): Promise<void>;
    /** A URL this page can load the blob from (an `<img>`, a `fetch`). */
    blobUrl(ref: BlobRef): string;
    readonly blobs: PageBlobs;
    /**
     * Opens the "Send to agent" popover: resolves when the person presses Send (the outcome reaches the backend's
     * `onSendOutcome`), rejects `cancelled` when they close it.
     */
    sendToAgent(options?: SendToAgentOptions): Promise<void>;
    /**
     * Whether `upload` can be used here: in the person's own windows in a web browser, or on another computer than the
     * daemon's. In the desktop app on the daemon's computer it is `false`: the files are there already.
     */
    readonly canUpload: boolean;
    /**
     * Uploads files the person chose in your page into the project, up to 2,000 at once and 2 GB each: from an
     * `<input type="file">` (with `webkitdirectory` for a folder; keep the folders' names, they are taken from the files), or
     * with their paths. Your plugin needs the right to write in the project (`files` with `$project`). One upload goes with
     * one act of the person's: the click on the input counts until the files come. Without it agentloft asks them first.
     * A `.git` folder is never uploaded. agentloft asks about names that are taken, shows how far it is with a way to cancel,
     * and says how it ended. Resolves then, and rejects with `cancelled` when the person or your `signal` ended it, and with
     * `notAllowed` as the reason without the right.
     */
    upload(files: Iterable<File | UploadItem>, options: UploadOptions): Promise<UploadResult>;
    /**
     * Takes files and folders that the person drags onto your page from outside, and puts them where `target` says. The drop
     * itself goes to agentloft, not to your page: in a browser and on another computer it uploads them, in the desktop app on
     * the daemon's own computer the daemon copies them from where they are. The right it needs and the limits are `upload`'s,
     * and agentloft asks about taken names, shows how far it is and says how it ended. The newest target is asked.
     */
    takeDrops(target: DropTarget): Registration;
}
export interface DropTarget {
    /**
     * Files are held over this point of the page: say which folder of the project would take them (`''` for its own), or null
     * for none, and show it. Asked again and again until `left`, also while they are held still.
     */
    over(x: number, y: number): string | null;
    /** They went away, or were let go: nothing is shown any more. */
    left(): void;
    /** They are in `folder` now: where each file is, from the project's folder. Not called when none came. */
    dropped?(paths: string[], folder: string): void;
}
/** A file to upload, with the path it gets under the folder: one the person dropped has its folder nowhere else. */
export interface UploadItem {
    readonly file: File;
    /** `docs/a.md`: with the folders it comes in, which are made when they are missing. */
    readonly path: string;
}
export interface UploadOptions {
    /** The project's folder they go into, relative to it; `''` for the project's own. */
    readonly folder: string;
    /** How far it is, in bytes. agentloft shows a line for it by itself. */
    readonly onProgress?: (progress: {
        readonly sent: number;
        readonly total: number;
    }) => void;
    /** Ends it: what is not whole in its place then is nowhere. */
    readonly signal?: AbortSignal;
}
export interface UploadResult {
    /** Where each file is now, relative to the project, in the order given: under another name when its own was taken; `null`
     * for one the person skipped, or that did not go. */
    readonly paths: readonly (string | null)[];
}
export interface PageBlobs {
    /** Uploads bytes (up to 64 MiB) for the backend to read with `ctx.blobs.get`. */
    put(data: Blob | ArrayBuffer | Uint8Array, options: BlobPutOptions): Promise<BlobRef>;
}
export interface BlobPutOptions {
    readonly type: string;
}

export declare const view: View;
/**
 * Takes the person's notes on the text under `root`, in a page of plain HTML ({@link View.takeNotes}): it tells what is
 * selected there, marks the notes and puts a number beside each. Leave 36 px free at the text's left for the numbers. The
 * page may change what is under `root` at any time; `root` itself stays. A note in a closed `<details>` opens it when the
 * person asks for it.
 */
export declare function takeTextNotes(root: Element): Registration;
