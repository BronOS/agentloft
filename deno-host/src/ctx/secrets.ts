import type { ProjectOptions, Secrets } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host } from "./host.ts";

const key = (k: unknown): string => {
  if (typeof k !== "string" || k === "") throw bad("a key is a non-empty string");
  return k;
};

export function secrets(host: Host): Secrets {
  return {
    async get(k: string, options?: ProjectOptions): Promise<string | null> {
      const r = await host.call<{ value?: string }>(
        "host.secrets.get",
        { key: key(k), project: options?.project },
        options,
      );
      return r.value ?? null;
    },
    async set(k: string, value: string, options?: ProjectOptions): Promise<void> {
      if (typeof value !== "string") throw bad("a secret is a string");
      await host.call("host.secrets.set", { key: key(k), value, project: options?.project }, options);
    },
    async delete(k: string, options?: ProjectOptions): Promise<void> {
      await host.call("host.secrets.delete", { key: key(k), project: options?.project }, options);
    },
  };
}
