import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LiveSocket, LiveVoiceStarter } from "../live-call-controller.ts";
import { boundedLiveHistory, liveInstructions, LiveSessionError, MAX_SDP_BYTES } from "../live-call.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { plainRecord } from "./codex-app-approval.ts";
import { GUEST_CONFINED_CODEX_ARGS } from "./codex-guest.ts";
import { codexConfigMcpServerNames, codexMcpDisableArgs } from "./codex-mcp-names.ts";
import { codexLaunch, codexLaunchSlot, spawnHoldingSlot } from "./codex-process.ts";
import { codexToolSurfaceArgs } from "./codex-tool-surface.ts";
import { CodexConnection } from "./codex-warm.ts";

const START_TIMEOUT_MS = 25_000;
const START_FAILED = "Codex could not start Live voice. Check that Codex is up to date and Live voice is available on your ChatGPT account.";
const SIGN_IN = "Sign in to Codex with ChatGPT in Settings → AI → Providers to start a Live call.";

function voiceArgs(env: NodeJS.ProcessEnv): string[] {
  return [
    "app-server", "--listen", "stdio://",
    "-c", 'model_provider="openai"',
    "-c", "features.realtime_conversation=true",
    "-c", "mcp_servers={}",
    ...codexMcpDisableArgs(codexConfigMcpServerNames(env)),
    ...codexToolSurfaceArgs(),
    ...GUEST_CONFINED_CODEX_ARGS,
    "-c", "features.apps=false", "-c", "features.remote_plugin=false", "-c", "features.hooks=false",
    "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false",
    "-c", "features.memories=false", "-c", "features.image_generation=false", "-c", "notify=[]",
  ];
}

function stopProblem(reason: unknown): LiveSessionError {
  if (reason === "signed-out") return new LiveSessionError(SIGN_IN, 422);
  if (reason instanceof DOMException && reason.name === "TimeoutError") return new LiveSessionError("Codex took too long to connect to Live voice. Try again.", 504);
  return new LiveSessionError("The call was cancelled.", 503);
}

export async function startCodexLive(input: Parameters<LiveVoiceStarter>[0] & { cli: string; env: NodeJS.ProcessEnv }): ReturnType<LiveVoiceStarter> {
  const { signal } = input;
  const starting = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
  const releaseSlot = await codexLaunchSlot(starting);
  if (!releaseSlot) throw stopProblem(starting.reason);
  let cwd: string | undefined;
  let connection: CodexConnection;
  try {
    cwd = mkdtempSync(join(tmpdir(), "omb-codex-voice-"));
    const workDir = cwd;
    const env = { ...input.env };
    delete env.OPENAI_BASE_URL;
    const [cli, args] = codexLaunch(input.cli, voiceArgs(env));
    const child = spawnHoldingSlot(releaseSlot, () => spawnCli(cli, args, { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe"], botWork: true }));
    connection = new CodexConnection(child);
  } catch {
    releaseSlot();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
    throw new LiveSessionError(START_FAILED, 502);
  }
  const workDir = cwd;

  let threadId = "";
  let live = false;
  let closed = false;
  let eventMs = -1;
  const createdAt = performance.now();
  const deltas = new Set<string>();
  const unavailable = () => new LiveSessionError(START_FAILED, 502);
  let rejectStartup!: (error: LiveSessionError) => void;
  const failed = new Promise<never>((_, reject) => { rejectStartup = reject; });
  let receiveSdp!: (sdp: string) => void;
  const answer = new Promise<string>((resolve) => { receiveSdp = resolve; });
  const socket: LiveSocket = {
    get readyState() { return closed ? 3 : live ? 1 : 0; },
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send(data) {
      const event = JSON.parse(data) as { type: string; content?: string };
      if (event.type === "session.close") {
        void connection.ask("thread/realtime/stop", { threadId }).then((result) => { if (!result) close(); });
      } else if (event.content && event.type === "session.thinking.append") {
        void connection.ask("thread/realtime/appendText", { threadId, text: event.content, role: "developer" })
          .then((result) => { if (!result) emit({ type: "error", error: { code: "codex-context" } }); });
      } else if (event.content && (event.type === "session.instructions.append" || event.type === "session.commentary.append")) {
        void connection.ask("thread/realtime/appendSpeech", { threadId, text: event.content })
          .then((result) => { if (!result) emit({ type: "error", error: { code: "codex-speech" } }); });
      }
    },
    close: () => close(),
  };
  const emit = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) });
  const nextMs = () => { eventMs = Math.max(eventMs + 1, Math.floor(performance.now() - createdAt)); return eventMs; };
  const close = (problem = unavailable()) => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", abort);
    starting.removeEventListener("abort", abortStartup);
    connection.detach();
    void killCliTree(connection.child, 1_000).then((stopped) => {
      if (stopped) rmSync(workDir, { recursive: true, force: true });
    }).catch(() => {});
    if (live) socket.onclose?.(null);
    else rejectStartup(problem);
  };
  const abort = () => {
    if (signal.reason === "signed-out") emit({ type: "session.closed", reason: "signed_out" });
    close(stopProblem(signal.reason));
  };
  const abortStartup = () => close(stopProblem(starting.reason));

  connection.attach({
    message(message) {
      if (connection.absorb(message)) return;
      const params = message?.params;
      if (!threadId || params?.threadId !== threadId) return;
      switch (message.method) {
        case "thread/realtime/sdp":
          if (typeof params.sdp === "string" && params.sdp && Buffer.byteLength(params.sdp) <= MAX_SDP_BYTES) receiveSdp(params.sdp);
          else close();
          break;
        case "thread/realtime/transcript/delta":
        case "thread/realtime/transcript/done": {
          const { role } = params;
          if (role !== "user" && role !== "assistant") return;
          const final = message.method === "thread/realtime/transcript/done";
          if (final && deltas.delete(role)) return;
          const text = final ? params.text : params.delta;
          if (typeof text !== "string" || !text) return;
          if (!final) deltas.add(role);
          const at = nextMs();
          emit({ type: role === "user" ? "session.input_transcript.delta" : "session.output_transcript.delta", delta: text, start_ms: at, end_ms: at });
          break;
        }
        case "thread/realtime/itemAdded": {
          const item = params.item;
          // The handoff signals intent. Only the sideband's user transcript can become a chat message.
          if (item?.type === "handoff_request" && typeof item.handoff_id === "string") {
            emit({ type: "session.delegation.created", offset_ms: nextMs(), delegation: { id: item.handoff_id, target: "client" } });
          }
          break;
        }
        case "thread/realtime/error":
        case "thread/realtime/closed":
          close();
          break;
      }
    },
    error: () => close(),
    close: () => close(),
  });
  connection.child.stdin.on("error", () => close());
  starting.addEventListener("abort", abortStartup, { once: true });

  const setup = async () => {
    if (starting.aborted) throw stopProblem(starting.reason);
    const rpc = async (method: string, params: unknown) => {
      const result = plainRecord(await connection.ask(method, params));
      if (!result || closed) throw unavailable();
      return result;
    };
    await rpc("initialize", {
      clientInfo: { name: "openmausbot", version: "1" },
      capabilities: { experimentalApi: true, optOutNotificationMethods: ["thread/realtime/outputAudio/delta"] },
    });
    connection.write({ jsonrpc: "2.0", method: "initialized" });
    const { account } = await rpc("account/read", { refreshToken: false });
    if (plainRecord(account)?.type !== "chatgpt") throw new LiveSessionError(SIGN_IN, 422);
    const config = plainRecord((await rpc("config/read", { cwd: workDir, includeLayers: false })).config);
    if (!config) throw unavailable();
    const servers = plainRecord(config.mcp_servers) ?? {};
    if (Object.values(servers).some((server) => plainRecord(server)?.enabled !== false)) {
      throw new LiveSessionError("Codex could not isolate Live voice from its configured tools.", 503);
    }
    const voices = plainRecord((await rpc("thread/realtime/listVoices", {})).voices);
    const voice = Array.isArray(voices?.v3) && voices.v3.includes(input.voice) ? input.voice : voices?.defaultV1;
    if (typeof voice !== "string") throw unavailable();
    const { thread } = await rpc("thread/start", {
      cwd: workDir, modelProvider: "openai", ephemeral: true, approvalPolicy: "never", sandbox: "read-only", environments: [],
      developerInstructions: "OpenMausBot handles the user's requests in its own thread. Take no action in this voice session.",
    });
    const id = plainRecord(thread)?.id;
    if (typeof id !== "string" || !id) throw unavailable();
    threadId = id;
    await rpc("thread/realtime/start", {
      threadId, version: "v3", model: "gpt-live-1-codex", outputModality: "audio", voice,
      transport: { type: "webrtc", sdp: input.sdp }, clientManagedHandoffs: true, includeStartupContext: false,
      prompt: `${liveInstructions(input.bot, { cloudHome: input.cloudHome, englishOnly: true })}\nAsk the user to review permission requests in the chat.`,
      initialItems: boundedLiveHistory(input.history),
    });
    return { sdp: await answer, voice, socket };
  };

  try {
    const session = await Promise.race([setup(), failed]);
    if (closed || starting.aborted) throw starting.aborted ? stopProblem(starting.reason) : unavailable();
    starting.removeEventListener("abort", abortStartup);
    signal.addEventListener("abort", abort, { once: true });
    live = true;
    return session;
  } catch (error) {
    close();
    throw error;
  } finally {
    releaseSlot();
  }
}
