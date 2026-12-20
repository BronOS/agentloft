// Codex for agentloft: the bundled adapter. Written only against the public plugin API.

import { definePlugin } from "agentloft:plugin";
import type { Ctx } from "agentloft:plugin";
import { codexAdapter, prune } from "./adapter.ts";

let ctx: Ctx | undefined;

export default definePlugin({
  activate(c: Ctx) {
    ctx = c;
    // Replies of terminals that went while the plugin was off.
    prune(c).catch((e) => c.log.warn("old replies were not pruned", { error: String(e) }));
  },
  agent: codexAdapter(() => {
    if (!ctx) throw new Error("the adapter is called before activate");
    return ctx;
  }),
});
