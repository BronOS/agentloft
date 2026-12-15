// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.
// Do not edit: change protocol/src and regenerate.

export const PROTOCOL_VERSION = 1;

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

export type ProjectId = string;

export type PingParams = Record<symbol, never>;

export type PingResult = { protocol: number, };

export type ProjectRenameParams = { project: ProjectId, name: string, };

export type ProjectRenameResult = { project: ProjectId, name: string, };

export type PrincipalKind = { "kind": "owner" } | { "kind": "guest", write: boolean, };

export type ErrorCode = "notHello" | "unauthenticated" | "badMessage" | "unknownMethod" | "badParams" | "refused" | "failed";

export type WireError = { code: ErrorCode, message: string, };

export type ClientMessage = { "type": "hello", token: string, protocol: number, } | { "type": "request", id: number, method: string, params: JsonValue, };

export type ServerMessage = { "type": "welcome", protocol: number, principal: PrincipalKind, } | { "type": "response", id: number, result: JsonValue, } | { "type": "error", id: number | null, error: WireError, };

export type Methods = {
  /** Liveness check; answers the daemon's protocol version. Requires `connected`. */
  "system.ping": { params: PingParams; result: PingResult };
  /** Rename a project. Requires `project.edit`. */
  "project.rename": { params: ProjectRenameParams; result: ProjectRenameResult };
};
