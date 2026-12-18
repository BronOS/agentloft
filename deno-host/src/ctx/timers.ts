import type { ProjectOptions, Timers } from "../../../sdk/src/plugin/ctx.ts";
import { bad, type Host, type Router } from "./host.ts";
import type { Registration } from "../../../sdk/src/plugin/base.ts";

export function timers(host: Host, router: Router): Timers {
  const routes = new Map<string, Registration>();
  return {
    async every(
      name: string,
      seconds: number,
      handler: (name: string) => void | Promise<void>,
      options?: ProjectOptions,
    ): Promise<void> {
      if (typeof name !== "string" || name === "") throw bad("a timer needs a name");
      // The shortest period is the daemon's rule (it refuses one under it); here only the shape.
      if (!Number.isInteger(seconds) || seconds < 1) throw bad("a timer runs every whole number of seconds");
      if (typeof handler !== "function") throw bad("a timer needs a handler");
      // The same name replaces the last: the handler here, the schedule in the daemon.
      routes.get(name)?.dispose();
      const route = router.on("timer", "name", name, async () => {
        await handler(name);
        return null;
      });
      routes.set(name, route);
      try {
        await host.call("host.timers.every", { name, seconds, project: options?.project }, options);
      } catch (e) {
        route.dispose();
        if (routes.get(name) === route) routes.delete(name);
        throw e;
      }
    },
    async cancel(name: string, options?: ProjectOptions): Promise<void> {
      await host.call("host.timers.cancel", { name, project: options?.project }, options);
      routes.get(name)?.dispose();
      routes.delete(name);
    },
  };
}
