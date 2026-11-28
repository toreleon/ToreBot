import type { Socket } from "node:net";

import { control } from "./scrcpy-wire.ts";

const MAX_CLIPBOARD_BYTES = 32 * 1024;
const ACK_SIZE = 9;

export function scrcpyClipboard(socket: Socket) {
  let sequence = 0n;
  let waiting = false;

  return async (text: string, signal?: AbortSignal) => {
    if (Buffer.byteLength(text) > MAX_CLIPBOARD_BYTES || waiting) throw new Error("The Phone cannot accept this clipboard operation.");
    const abort = AbortSignal.any([AbortSignal.timeout(4_000), ...(signal ? [signal] : [])]);
    abort.throwIfAborted();
    waiting = true;
    const expected = ++sequence;
    try {
      await new Promise<void>((resolve, reject) => {
        let bytes: Buffer = Buffer.alloc(0);
        let acknowledged = false;
        function finish(error?: Error) {
          socket.off("data", receive);
          socket.off("close", closed);
          abort.removeEventListener("abort", closed);
          if (error) reject(error);
          else resolve();
        }
        function closed() { finish(new Error("Android did not confirm the clipboard text.")); }
        function receive(chunk: Buffer) {
          bytes = Buffer.concat([bytes, chunk]);
          if (!acknowledged) {
            if (bytes.length < ACK_SIZE) return;
            if (bytes[0] !== 1 || bytes.readBigUInt64BE(1) !== expected) return closed();
            acknowledged = true;
            bytes = bytes.subarray(ACK_SIZE);
            socket.write(control.readClipboard());
          }
          if (bytes.length < 5) return;
          const length = bytes.readUInt32BE(1);
          if (bytes[0] !== 0 || length > MAX_CLIPBOARD_BYTES) return closed();
          if (bytes.length < 5 + length) return;
          if (bytes.subarray(5, 5 + length).toString("utf8") !== text) return closed();
          finish();
        }
        socket.on("data", receive);
        socket.once("close", closed);
        abort.addEventListener("abort", closed, { once: true });
        socket.write(control.writeClipboard(text, expected), (error) => { if (error) closed(); });
      });
    } finally {
      waiting = false;
    }
  };
}
