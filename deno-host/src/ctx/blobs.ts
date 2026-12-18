import type { BlobRef, CallOptions } from "../../../sdk/src/plugin/base.ts";
import type { BlobPutOptions, Blobs } from "../../../sdk/src/plugin/ctx.ts";
import { AgentloftError } from "../../../sdk/src/plugin/errors.ts";
import { bad, drain, type Host } from "./host.ts";

export const MAX_BLOB = 64 * 1024 * 1024;

export function blobs(host: Host): Blobs {
  return {
    async put(data: Uint8Array | Blob, options: BlobPutOptions): Promise<BlobRef> {
      if (typeof options?.type !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(options.type)) {
        throw bad("blobs.put needs a media type, e.g. image/png");
      }
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
      if (bytes.length > MAX_BLOB) {
        throw new AgentloftError("limited", "a blob is at most 64 MiB", { reason: "tooBig" });
      }
      const { id, stream } = host.rpc.streams.write();
      const answer = host.call<BlobRef>(
        "host.blobs.put",
        { type: options.type, size: bytes.length, stream: id },
        options,
      );
      const writer = stream.getWriter();
      // A refusal answers before the bytes are all sent: stop writing then, never wait on a stream nobody reads.
      answer.catch((e) => writer.abort(e).catch(() => {}));
      try {
        for (let i = 0; i < bytes.length; i += 256 * 1024) await writer.write(bytes.subarray(i, i + 256 * 1024));
        await writer.close();
      } catch {
        // the answer says why
      }
      return answer;
    },
    async get(ref: BlobRef, options?: CallOptions): Promise<Uint8Array> {
      const r = await host.call<{ type: string; size: number; stream: number }>("host.blobs.get", { ref }, options);
      return drain(host.rpc.streams.read(r.stream), MAX_BLOB);
    },
  };
}
