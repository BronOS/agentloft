// Echoes every frame it reads on stdin back on stdout, re-encoded: the daemon's tests check both sides of the link
// read and write the same bytes.
import { encode, FrameReader } from "../../src/link.ts";

const reader = new FrameReader(Deno.stdin.readable);
const out = Deno.stdout.writable.getWriter();
for (let f = await reader.next(); f; f = await reader.next()) {
  await out.write(encode(f));
}
await out.close();
