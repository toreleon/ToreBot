import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import type { UiNode } from "../drivers/phone-proxy.ts";
import { killCliTree, spawnCli } from "../procs.ts";

const PACKAGE = "org.openmausbot.uireader";
const RUNNER = `${PACKAGE}/.ProfileReader`;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_NODES = 2400;

type ReaderDeps = {
  adbPath: string;
  adbArgs: string[];
  run(args: string[]): Promise<Buffer>;
  checkClaim(): Promise<void>;
};

type NativeProfileReader = { read(): Promise<UiNode[]>; close(): Promise<void> };
type WireNode = Omit<UiNode, "parent"> & { parent: number };

export function decodeProfileNodes(payload: string, packageName = "com.tinder"): UiNode[] {
  const rows: unknown = JSON.parse(payload);
  if (!Array.isArray(rows) || rows.length > MAX_NODES) throw new Error("Invalid Android profile UI tree.");
  const nodes: UiNode[] = [];
  for (const row of rows as WireNode[]) {
    if (!row || row.packageName !== packageName || !Number.isSafeInteger(row.parent) || row.parent < -1 || row.parent >= nodes.length ||
        !Array.isArray(row.bounds) || row.bounds.length !== 4 || !row.bounds.every(Number.isSafeInteger) ||
        ![row.text, row.description, row.className, row.id].every((field) => typeof field === "string")) {
      throw new Error("Invalid Android profile UI node.");
    }
    const { parent, ...node } = row;
    nodes.push({ ...node, parent: nodes[parent] });
  }
  return nodes.filter((node) => node.text || node.description || node.id || node.clickable);
}

function frames(socket: Socket) {
  const chunks: AsyncIterator<Buffer> = socket[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  async function take(bytes: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let remaining = bytes; remaining > 0;) {
      if (!rest.length) {
        const chunk = await chunks.next();
        if (chunk.done) throw new Error("Android's profile reader disconnected.");
        rest = chunk.value;
      }
      const used = Math.min(rest.length, remaining);
      parts.push(rest.subarray(0, used));
      rest = rest.subarray(used);
      remaining -= used;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, bytes);
  }
  return async () => {
    const length = (await take(4)).readUInt32BE(0);
    if (!length || length > MAX_BYTES) throw new Error("Invalid Android profile reader frame.");
    return (await take(length)).toString("utf8");
  };
}

export function readNativeDisplay(run: ReaderDeps["run"], display: { id: number; packageName: string; androidUser: number }) {
  return run(["shell", "am", "instrument", "-w", "-r", "--user", String(display.androidUser),
    "-e", "display", String(display.id), "-e", "package", display.packageName, RUNNER]).then((raw) => {
    const report = raw.toString("utf8");
    const encoded = [...report.matchAll(/^INSTRUMENTATION_STATUS: phoneNodes=([A-Za-z0-9+/=]+)\r?$/gm)].map((match) => match[1]).join("");
    if (!/^INSTRUMENTATION_CODE: -1\s*$/m.test(report) || !encoded || encoded.length > Math.ceil(MAX_BYTES / 3) * 4) {
      throw new Error("The Android UI Reader could not read this display. Check that the current reader is installed and try again.");
    }
    return decodeProfileNodes(Buffer.from(encoded, "base64").toString("utf8"), display.packageName);
  });
}

export async function openNativeProfileReader(deps: ReaderDeps): Promise<NativeProfileReader | undefined> {
  await deps.checkClaim();
  const installed = await deps.run(["shell", "pm", "path", PACKAGE]).catch(() => null);
  if (!installed?.toString("utf8").startsWith("package:")) return;

  const listener = createServer();
  listener.maxConnections = 1;
  const token = randomBytes(24).toString("hex");
  let devicePort: number | undefined;
  let runner: ReturnType<typeof spawnCli> | undefined;
  let socket: Socket | undefined;
  let exited: Promise<void> | undefined;
  listener.on("connection", (client) => {
    if (!runner) client.destroy();
  });

  const close = async () => {
    if (listener.listening) listener.close();
    socket?.destroy();
    if (exited) await Promise.race([exited, delay(1_000, undefined, { ref: false })]);
    if (runner && runner.exitCode === null && runner.signalCode === null) await killCliTree(runner, 500);
    if (devicePort) await deps.run(["reverse", "--remove", `tcp:${devicePort}`]).catch(() => {});
  };

  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = (listener.address() as AddressInfo).port;
    await deps.checkClaim();
    const reversed = await deps.run(["reverse", "tcp:0", `tcp:${port}`]);
    const allocated = Number(reversed.toString("utf8").trim());
    if (!Number.isInteger(allocated) || allocated < 1 || allocated > 65_535) throw new Error("Android did not allocate a reader port.");
    devicePort = allocated;

    await deps.checkClaim();
    const stopped = new AbortController();
    runner = spawnCli(deps.adbPath, [...deps.adbArgs, "shell", "am", "instrument", "-w", "-e", "port", String(devicePort), "-e", "token", token, RUNNER],
      { stdio: ["ignore", "pipe", "pipe"] });
    runner.stdout.resume();
    runner.stderr.resume();
    exited = new Promise((resolve) => {
      const stop = () => { stopped.abort(); resolve(); };
      runner!.once("exit", stop);
      runner!.once("error", stop);
    });
    [socket] = await once(listener, "connection", { signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(6_000)]) }) as [Socket];
    listener.close();
    const client = socket;
    client.setTimeout(8_000, () => client.destroy(new Error("Android's profile reader timed out.")));
    const frame = frames(client);
    // Security: only the instrumentation with this call's token may send UI data over the forwarded socket.
    if (await frame() !== `openmausbot-profile/1 ${token}`) throw new Error("Invalid Android profile reader handshake.");
    return {
      async read() {
        await deps.checkClaim();
        client.write("r");
        return decodeProfileNodes(await frame());
      },
      close,
    };
  } catch {
    await close();
    await deps.checkClaim();
    return undefined;
  }
}
