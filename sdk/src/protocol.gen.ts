// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.
// Do not edit: change protocol/src and regenerate.

export const PROTOCOL_VERSION = 1;

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ProjectId = string;

export type TerminalId = number;

export type Empty = Record<symbol, never>;

export type PingParams = Record<symbol, never>;

export type PingResult = { protocol: number, };

export type ProjectRenameParams = { project: ProjectId, name: string, };

export type ProjectRenameResult = { project: ProjectId, name: string, };

export type TerminalOpenParams = { project: ProjectId, 
/**
 * The program and its arguments, run without a shell; `null` runs the login shell.
 */
argv: Array<string> | null, cols: number, rows: number, };

export type TerminalOpenResult = { terminal: TerminalId, };

export type TerminalCloseParams = { terminal: TerminalId, };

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

export type PrincipalKind = { "kind": "owner" } | { "kind": "guest", write: boolean, };

export type ErrorCode = "notHello" | "unauthenticated" | "badMessage" | "unknownMethod" | "badParams" | "refused" | "failed";

export type WireError = { code: ErrorCode, message: string, };

export type ClientMessage = { "type": "hello", token: string, protocol: number, } | { "type": "request", id: number, method: string, params: JsonValue, };

export type ServerMessage = { "type": "welcome", protocol: number, principal: PrincipalKind, 
/**
 * This connection's id, minted by the daemon, so a client can tell whether it owns a terminal's size.
 */
connection: number, } | { "type": "response", id: number, result: JsonValue, } | { "type": "error", id: number | null, error: WireError, } | { "type": "event", topic: string, seq: number, data: JsonValue, };

export type Methods = {
  /** Liveness check; answers the daemon's protocol version. Requires `connected`. */
  "system.ping": { params: PingParams; result: PingResult };
  /** Rename a project. Requires `project.edit`. */
  "project.rename": { params: ProjectRenameParams; result: ProjectRenameResult };
  /** Open a terminal in a project's folder; the caller is not attached by it. Requires `terminal.manage`. */
  "terminal.open": { params: TerminalOpenParams; result: TerminalOpenResult };
  /** Close a terminal: its process group is killed. Requires `terminal.manage`. */
  "terminal.close": { params: TerminalCloseParams; result: Empty };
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
};

export type Events = {
  /** A terminal's size or size owner changed; in order with its output frames. Requires `terminal.read`. */
  "terminal.size": TerminalSizeData;
  /** A terminal's program exited. Requires `terminal.read`. */
  "terminal.exit": TerminalExitData;
};
