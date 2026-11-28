import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { LiveCallState, LiveSettings } from "../shared/wire.ts";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { openSse } from "./testing/sse.ts";

it("uses Codex's ChatGPT sign-in for a call without an OpenAI key", async () => {
  const controls = mkdtempSync(join(tmpdir(), "omb-codex-live-fixture-"));
  const callLog = join(controls, "rpc.jsonl");
  const events = join(controls, "events.json");
  let fixture: Awaited<ReturnType<typeof launchVerificationServer>> | undefined;
  let stream: Awaited<ReturnType<typeof openSse>> | undefined;
  try {
    fixture = await launchVerificationServer({ FAKE_CODEX_CALL_LOG: callLog, FAKE_CODEX_REALTIME_EVENTS: events, FAKE_CODEX_MCP_CONFIG: "{}" },
      undefined, undefined, undefined, undefined, undefined, ["codex"]);
    const { url, logPath } = fixture.info;
    const post = async <T = unknown>(path: string, body: unknown) => {
      const response = await fetch(`${url}${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: await response.json() as T };
    };
    const rpc = (): Array<{ pid: number; method: string; params: Record<string, unknown> }> => existsSync(callLog)
      ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const create = async (instanceId: string, model: string) => {
      const result = await post<{ bot: { id: string; threadId: string } }>("/api/bots", { modelSelection: { instanceId, model } });
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      return result.body.bot;
    };
    const config = await fetch(`${url}/api/config`).then(async (response) => await response.json() as { live: LiveSettings });
    expect(config.live).toMatchObject({ configured: false });
    expect(config.live).not.toHaveProperty("keySource");
    const codexBot = await create("codex", "gpt-fake-default");
    const claudeBot = await create("claude", "claude-fake");
    const sdp = "v=fixture-offer\r\n";
    const start = (botId: string) => post<{ call: LiveCallState }>("/api/live/session", { botId, client: "desktop", sdp });
    expect(await start(claudeBot.id)).toMatchObject({ status: 409, body: { needsKey: true } });

    stream = await openSse(`${url}/api/events`);
    const session = await start(codexBot.id);
    expect(session, readFileSync(logPath, "utf8").slice(-3_000)).toMatchObject({ status: 201, body: {
      call: { voiceSource: "codex", botId: codexBot.id, threadId: codexBot.threadId, status: "live", voice: "marin" },
      transport: { type: "webrtc", sdp: "v=fixture-answer\r\n" },
    } });
    const call = session.body.call;
    const startRpc = rpc().find(({ method }) => method === "thread/realtime/start");
    expect(startRpc?.params).toMatchObject({ version: "v3", outputModality: "audio", transport: { type: "webrtc", sdp }, prompt: expect.stringContaining("Always reply in English.") });
    expect(rpc().filter(({ pid }) => pid === startRpc?.pid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "account/read", params: { refreshToken: false } }),
      expect.objectContaining({ method: "thread/start", params: expect.objectContaining({ ephemeral: true, sandbox: "read-only", environments: [] }) }),
    ]));
    const heard = "How many sides does a triangle have?";
    writeFileSync(events, JSON.stringify([
      { method: "thread/realtime/transcript/delta", params: { role: "user", delta: heard } },
      { method: "thread/realtime/transcript/done", params: { role: "user", text: heard } },
      { method: "thread/realtime/itemAdded", params: { item: { type: "handoff_request", handoff_id: "handoff-1", input_transcript: "A different sentence." } } },
    ]));
    const asked = await stream.until((frame) => frame.kind === "message" && frame.threadId === call.threadId && frame.message?.via === "call");
    expect(asked.message).toMatchObject({ role: "user", callId: call.callId, text: heard });
    await expect.poll(() => rpc().find(({ method, params }) => method === "thread/realtime/appendSpeech" && String(params.text).includes("done from fake codex")), { timeout: 10_000 })
      .toMatchObject({ pid: startRpc?.pid });

    const ended = await post("/api/live/call/end", { callId: call.callId });
    expect(ended).toMatchObject({ status: 200, body: { call: { status: "ended", endReason: "hung-up" } } });
    expect(rpc()).toEqual(expect.arrayContaining([expect.objectContaining({ pid: startRpc?.pid, method: "thread/realtime/stop" })]));
    await stream.until((frame) => frame.kind === "message" && frame.message?.kind === "call" && frame.message?.call?.callId === call.callId);
    expect(await fetch(`${url}/api/live/call`).then((response) => response.json())).toEqual({ call: null });
    console.info(JSON.stringify({ url, logPath, callId: call.callId, threadId: call.threadId }));
  } finally {
    stream?.close();
    await fixture?.close();
    await removeTempDir(controls);
  }
}, 60_000);
