import { readStdioLines } from "../stdio-lines.ts";
import { ANDROID_EMULATOR_TOOL } from "../../shared/android-emulator.ts";
import type { EnsureClaim } from "./phone-proxy.ts";

type Json = Record<string, unknown>;
type Tool = { name: string; inputSchema: unknown; description: string };

type PhoneMcpRuntime = {
  managed: boolean;
  emulatorName?: string;
  instructions?: string;
  tools: readonly Tool[];
  ensureClaim: EnsureClaim;
  call(name: string, args: Json, claim: EnsureClaim, signal?: AbortSignal): Promise<unknown>;
  validates(name: string, args: Json): string | undefined;
};

const send = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);
const ok = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
const phoneRpcError = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

export function runPhoneMcp(runtime: PhoneMcpRuntime) {
  const calls = new Map<unknown, AbortController>();
  let activeCalls = 0;
  let exclusiveCallRunning = false;

  async function handle(message: Json) {
    const { id, method } = message;
    const params = (message.params ?? {}) as Json;
    if (method === "initialize") return ok(id, {
      protocolVersion: String(params.protocolVersion ?? "2024-11-05"),
      capabilities: { tools: {} },
      serverInfo: { name: runtime.managed ? "openmausbot-android-emulator" : "openmausbot-phone", version: "1" },
      ...(runtime.instructions ? { instructions: runtime.instructions } : {}),
    });
    if (method === "notifications/cancelled") calls.get(params.requestId)?.abort();
    if (method === "notifications/initialized" || method === "notifications/cancelled") return;
    if (method === "ping") return ok(id, {});
    const { tools, emulatorName } = runtime;
    if (method === "tools/list") return ok(id, { tools: emulatorName ? tools.map((tool) => tool.name === "status"
      ? { ...tool, description: `Check whether the ${emulatorName} Android emulator is ready.` }
      : tool) : tools });
    if (method === "tools/call") {
      const name = String(params.name ?? "");
      if (!tools.some((tool) => tool.name === name)) return phoneRpcError(id, -32602, `Unknown tool: ${name}`);
      const args = (params.arguments ?? {}) as Json;
      const problem = runtime.validates(name, args);
      if (problem) return phoneRpcError(id, -32602, problem);
      const exclusive = runtime.managed && name !== "status";
      if (exclusiveCallRunning || (exclusive && activeCalls > 0)) {
        return ok(id, { isError: true, content: [{ type: "text", text: "A Phone tool call is in progress. Wait for it to finish." }] });
      }
      activeCalls++;
      exclusiveCallRunning = exclusive;
      const controller = name === "batch" || exclusive ? new AbortController() : undefined;
      if (controller) calls.set(id, controller);
      const cancelled = { ok: false, message: "The client cancelled this call." } as const;
      const stillWanted: EnsureClaim = async (midCall, tool) => {
        if (controller?.signal.aborted) return cancelled;
        const stillClaimed = await runtime.ensureClaim(midCall, tool);
        return controller?.signal.aborted ? cancelled : stillClaimed;
      };
      try {
        return ok(id, await runtime.call(name, args, stillWanted, controller?.signal));
      } finally {
        calls.delete(id);
        activeCalls--;
        exclusiveCallRunning = false;
      }
    }
    if (id !== undefined) return phoneRpcError(id, -32601, `Method not found: ${String(method)}`);
  }

  readStdioLines(process.stdin, (line) => {
    try {
      const message = JSON.parse(line) as Json;
      void handle(message).catch((error) => phoneRpcError(message.id, -32603, error instanceof Error ? error.message : String(error)));
    } catch {}
  });
}

export async function callManagedPhone(name: string, args: Json, signal?: AbortSignal) {
  const { OMB_HARNESS_URL: harness, OMB_ANDROID_EMULATOR_TOKEN: token } = process.env;
  if (harness && token) {
    try {
      const response = await fetch(new URL(ANDROID_EMULATOR_TOOL, harness), {
        method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name, args }), signal,
      });
      const result = await response.json() as { result?: unknown; error?: string };
      if (response.ok && result.result !== undefined) return result.result;
      if (result.error) return failed(result.error);
    } catch {}
  }
  return failed(signal?.aborted ? "The client cancelled this call." : "OpenMausBot could not reach the assigned Phone. Read its screen before retrying.");
}

const failed = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
