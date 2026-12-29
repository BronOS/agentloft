// ctx.rooms: the plugin's rooms. Each method is one host call; the daemon checks the right and that the room is this
// plugin's.

import type { CallOptions } from "../../../sdk/src/plugin/base.ts";
import type {
  ProjectOptions,
  RoomCreateOptions,
  RoomDocs,
  RoomDocument,
  RoomInfo,
  RoomInvite,
  RoomLog,
  RoomLogOptions,
  RoomMember,
  RoomMemberOptions,
  RoomOpenOptions,
  RoomRemoved,
  RoomRemoveOptions,
  Rooms,
  RoomSentTo,
} from "../../../sdk/src/plugin/ctx.ts";
import type { RoomId, TerminalId } from "../../../sdk/src/plugin/from.ts";
import type { TerminalHandle } from "../../../sdk/src/plugin/handles.ts";
import { opened } from "./agents.ts";
import { bad, type Host } from "./host.ts";

/** A member as a plugin sees it: not how its delivery stands, which is between the person and the agent. */
const member = (m: RoomMember): RoomMember => ({
  terminal: m.terminal,
  name: m.name,
  coordinator: m.coordinator,
  unread: m.unread,
});

const info = (r: RoomInfo): RoomInfo => ({
  id: r.id,
  project: r.project,
  title: r.title,
  paused: Boolean(r.paused),
  ended: r.ended,
  members: r.members.map(member),
});

export function rooms(host: Host): Rooms {
  const list = async (options?: ProjectOptions): Promise<RoomInfo[]> => {
    const r = await host.call<{ rooms: RoomInfo[] }>("host.rooms.list", {
      project: host.project(options?.project),
    }, options);
    return r.rooms.map(info);
  };
  return {
    async create(options: RoomCreateOptions): Promise<RoomId> {
      if (typeof options?.title !== "string") throw bad("create needs a title: { title }");
      const project = host.project(options.project);
      return (await host.call<{ room: RoomId }>("host.rooms.create", { project, title: options.title }, options)).room;
    },
    list,
    async open(room: RoomId, options: RoomOpenOptions): Promise<TerminalHandle> {
      if (typeof options?.agent !== "string" || options.agent === "") throw bad("open needs an agent's id: { agent }");
      if (typeof options.name !== "string") throw bad("open needs the member's name: { name }");
      const r = await host.call<{ terminal: TerminalId; sub: number }>("host.rooms.open", {
        room,
        agent: options.agent,
        name: options.name,
        coordinator: options.coordinator,
        model: options.model,
        effort: options.effort,
        place: options.place,
        cwd: options.cwd,
        mode: options.mode,
      }, options);
      return opened(host, r);
    },
    async remove(room: RoomId, name: string, options?: RoomRemoveOptions): Promise<RoomRemoved> {
      if (typeof name !== "string") throw bad("remove needs the member's name");
      const params = { room, name, close: options?.close };
      const { closed } = await host.call<{ closed: boolean }>("host.rooms.remove", params, options);
      return { closed };
    },
    async invite(room: RoomId, options: RoomMemberOptions, call?: CallOptions): Promise<RoomInvite> {
      if (typeof options?.name !== "string") throw bad("invite needs the member's name: { name }");
      const params = { room, name: options.name, coordinator: options.coordinator };
      const { invite } = await host.call<{ invite: string }>("host.rooms.invite", params, call);
      return { invite, command: `aloft room join ${invite}` };
    },
    async send(room: RoomId, to: string, text: string, options?: CallOptions): Promise<RoomSentTo[]> {
      if (typeof to !== "string") throw bad('send needs a member\'s name, or "all"');
      if (typeof text !== "string") throw bad("send takes the text as a string");
      return (await host.call<{ to: RoomSentTo[] }>("host.rooms.send", { room, to, text }, options)).to;
    },
    async members(room: RoomId, options?: CallOptions): Promise<readonly RoomMember[]> {
      const found = (await list(options)).find((r) => r.id === room);
      if (found === undefined) throw bad("this plugin has no such room");
      return found.members;
    },
    log(room: RoomId, options?: RoomLogOptions): Promise<RoomLog> {
      return host.call<RoomLog>("host.rooms.log", { room, after: options?.after, before: options?.before }, options);
    },
    docs(room: RoomId): RoomDocs {
      return {
        async list(options?: CallOptions): Promise<RoomDocument[]> {
          return (await host.call<{ docs: RoomDocument[] }>("host.rooms.docs", { room }, options)).docs;
        },
        async get(path: string, options?: CallOptions): Promise<string> {
          return (await host.call<{ text: string }>("host.rooms.doc", { room, path }, options)).text;
        },
        async put(path: string, text: string, options?: CallOptions): Promise<void> {
          if (typeof text !== "string") throw bad("put takes the text as a string");
          await host.call("host.rooms.putDoc", { room, path, text }, options);
        },
      };
    },
    async end(room: RoomId, options?: CallOptions): Promise<void> {
      await host.call("host.rooms.end", { room }, options);
    },
    async delete(room: RoomId, options?: CallOptions): Promise<void> {
      await host.call("host.rooms.delete", { room }, options);
    },
  };
}
