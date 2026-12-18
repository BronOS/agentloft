// A plugin as the host library sees it: a default export with activate, deactivate and check. The test drives it
// through globalThis.fixture.
type Fixture = { events: string[]; release?: () => void; fail?: boolean };
const f = ((globalThis as Record<string, unknown>).fixture ??= { events: [] }) as Fixture;

export default {
  async activate(ctx: { rpc: { handle(kind: string, cb: (p: unknown) => unknown): unknown }; info: unknown }) {
    f.events.push("activate " + JSON.stringify(ctx.info));
    if (f.fail) throw new Error("activate failed on purpose");
    ctx.rpc.handle("command", (p) => {
      f.events.push("command " + JSON.stringify(p));
      return { stdout: "", code: 0 };
    });
    await new Promise<void>((r) => (f.release = r));
    f.events.push("activated");
  },
  deactivate(reason: string) {
    f.events.push("deactivate " + reason);
  },
  check() {
    return { ok: true, message: "fine" };
  },
};
