// The public types are written by hand (the plugin API freezes, the wire does not); this file fails to compile when
// one of them no longer matches its twin in the generated protocol types (sdk/src/plugin.gen.ts), brands aside.
// Nothing imports it at run time; the SDK's tests type-check it with the pinned Deno.

import type * as W from "../../../sdk/src/plugin.gen.ts";
import type * as P from "../../../sdk/src/plugin/index.ts";

/** A type with its brands and readonly marks taken off, and the SDK's `Json` as the wire's, to compare with the wire's. */
type Plain<T> = [T] extends [P.Json] ? ([P.Json] extends [T] ? W.JsonValue : Brandless<T>) : Brandless<T>;

type Brandless<T> = T extends string & { readonly __brand: unknown } ? string
  : T extends number & { readonly __brand: unknown } ? number
  : T extends readonly (infer U)[] ? Plain<U>[]
  : T extends object ? { -readonly [K in keyof T]: Plain<T[K]> }
  : T;

/** Every key of every member of a union: an optional field one side lacks still differs. */
type Keys<T> = T extends unknown ? keyof T : never;
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Same<A, B> = Mutual<A, B> extends true ? Mutual<Keys<A>, Keys<B>> : false;
type Is<A, B> = [A] extends [B] ? true : false;

// Exactly the wire's.
export const from: Same<Plain<P.From>, W.From> = true;
export const principal: Same<Plain<P.Principal>, W.FromPrincipal> = true;
export const errorCode: Same<P.ErrorCode, W.PluginErrorCode> = true;
export const stopReason: Same<P.StopReason, W.StopReason> = true;
export const viewHost: Same<P.ViewHost, W.ViewHost> = true;
export const actionTarget: Same<Plain<P.ActionTarget>, Plain<W.ActionTarget>> = true;
export const blobRef: Same<Plain<P.BlobRef>, W.BlobRef> = true;
export const viewInstance: Same<Plain<Omit<P.ViewInstance, "post">>, W.ViewInstanceInfo> = true;
export const fileKind: Same<P.FileKind, W.FileKind> = true;
export const fileEntry: Same<Plain<P.FileEntry>, W.FileEntry> = true;
export const fileStat: Same<Plain<P.FileStat>, W.FileStat> = true;
export const serviceProvider: Same<Plain<P.ServiceProvider>, W.ServiceProvider> = true;
export const oauthProvider: Same<Plain<P.OAuthProvider>, W.OAuthProvider> = true;
export const oauthToken: Same<Plain<P.OAuthToken>, W.OAuthToken> = true;
export const focus: Same<P.ViewFocus, W.Focus> = true;
export const level: Same<P.NoticeLevel, W.NoticeLevel> = true;
export const killSignal: Same<P.KillSignal, W.KillSignal> = true;
export const settingType: Same<P.SettingType, W.FieldType> = true;
export const terminalPlace: Same<Plain<P.TerminalPlace>, W.TerminalPlace> = true;
export const projectState: Same<Plain<P.ProjectState>, W.ProjectSummary> = true;
export const terminalInfo: Same<Plain<P.TerminalInfo>, W.TerminalSummary> = true;
export const storeKey: Same<Plain<P.StoreKey>, W.StorageKey> = true;
export const oauthFailure: Same<P.OAuthFailure, W.OAuthReason> = true;
// How agentloft installs an agent is the person's: core takes it out before a plugin hears of the agent.
type OwnersOfAgent = "installer" | "found" | "installing" | "pathLine" | "advice";
export const agentKind: Same<Plain<P.AgentKind>, Omit<W.AgentInfo, OwnersOfAgent>> = true;
export const agentInfo: Same<Plain<P.AgentInfo>, W.AgentSummary> = true;
export const agentStatus: Same<P.AgentStatus, W.AgentStatus> = true;
export const agentState: Same<P.AgentState, W.AgentState> = true;
export const sendOutcome: Same<Plain<P.SendOutcome>, W.SendOutcomeData> = true;
export const launchInput: Same<Plain<P.LaunchInput>, W.LaunchInput> = true;
export const resumeInput: Same<Plain<P.ResumeInput>, W.ResumeInput> = true;
// An optional Json field reads as Json or undefined, which Plain does not map: the payload is the wire's JSON.
export const hookInput: Same<Plain<Omit<P.HookInput, "payload">>, Omit<W.HookInput, "payload">> = true;
export const replyInput: Same<Plain<P.ReplyInput>, W.ReplyInput> = true;
export const latestReply: Same<Plain<P.LatestReply>, W.LatestReply> = true;
// The wire's words for a closed placement are a subset of the SDK's (which adds its own: stopped, sent).
export const closeHow: Is<"person" | "plugin" | "project", P.CloseHow> = true;

// What a plugin passes must be something the wire takes.
export const detected: Is<Plain<P.Detected>, W.Detected> = true;
export const adapterLaunch: Is<Plain<P.AdapterLaunch>, W.AdapterLaunch> = true;
export const hookAnswer: Is<Plain<P.HookAnswer>, W.HookAnswer> = true;
export const actionState: Is<Omit<Plain<P.ActionState>, "badge">, Omit<W.ActionState, "badge">> = true;
export const plugin: Is<Plain<Omit<P.PluginInfo, "sdk">>, W.HostPlugin> = true;
export const project: Same<Plain<P.ProjectInfo>, W.HostProject> = true;
