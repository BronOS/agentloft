// An agent adapter as a plugin writes one, checked against the SDK's types (definePlugin returns what it is given;
// the test reads only this folder). The test reads what it heard through globalThis.agentFixture.

import type { PluginDefinition } from "../../../sdk/src/plugin/index.ts";

const heard = ((globalThis as Record<string, unknown>).agentFixture ??= []) as unknown[];

export default {
  activate(ctx) {
    ctx.agents.onSendOutcome((o) => void heard.push(o));
  },
  agent: {
    detect: () => ({
      installed: true,
      version: "1.0",
      signedIn: true,
      models: [{ id: "default", label: "Default" }],
      efforts: [],
    }),
    launch: (input) => ({ argv: ["qa-agent", input.folder] }),
    resume: (input) => ({ argv: ["qa-agent", "--resume", input.sessionId] }),
    // A text field the answer must never carry: the host drops it.
    onHook: () => ({ status: "busy", title: "x".repeat(250), reply: "typed into the agent" }) as never,
    trusted: () => true,
  },
} satisfies PluginDefinition;
