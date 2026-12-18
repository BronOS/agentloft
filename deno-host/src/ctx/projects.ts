import type { CallOptions, Registration } from "../../../sdk/src/plugin/base.ts";
import type { Projects, ProjectState } from "../../../sdk/src/plugin/ctx.ts";
import { type Host, watchState } from "./host.ts";

const list = (s: unknown) =>
  (Array.isArray(s) ? s : ((s as { projects?: ProjectState[] }).projects ?? [])) as readonly ProjectState[];

export function projects(host: Host): Projects {
  return {
    async list(options?: CallOptions): Promise<ProjectState[]> {
      const r = await host.call<{ projects: ProjectState[] }>("host.projects.list", {}, options);
      return r.projects;
    },
    watch(handler: (projects: readonly ProjectState[]) => void, options?: CallOptions): Promise<Registration> {
      return watchState(host, "host.projects.watch", {}, options, list, handler);
    },
  };
}
