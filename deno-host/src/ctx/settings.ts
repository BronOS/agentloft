import type { Registration } from "../../../sdk/src/plugin/base.ts";
import type { ProjectOptions, Settings, SettingsValues } from "../../../sdk/src/plugin/ctx.ts";
import { type Host, watchState } from "./host.ts";

export function settings(host: Host): Settings {
  return {
    async get(options?: ProjectOptions): Promise<SettingsValues> {
      const r = await host.call<{ values: SettingsValues }>(
        "host.settings.get",
        { project: options?.project },
        options,
      );
      return r.values;
    },
    async secret(key: string, options?: ProjectOptions): Promise<string | null> {
      const r = await host.call<{ value?: string }>(
        "host.settings.secret",
        { key, project: options?.project },
        options,
      );
      return r.value ?? null;
    },
    watch(handler: (values: SettingsValues) => void, options?: ProjectOptions): Promise<Registration> {
      const map = (s: unknown) => ((s as { values?: SettingsValues }).values ?? (s as SettingsValues));
      return watchState(host, "host.settings.watch", { project: options?.project }, options, map, handler);
    },
  };
}
