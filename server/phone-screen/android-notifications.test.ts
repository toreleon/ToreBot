import { describe, expect, it, vi } from "vitest";

import { createAndroidMessageWatcher, parseAndroidNotification as parseTinderMessageNotification, tinderMessageHookId, type AndroidMessageTarget, type AndroidNotification as TinderMessageNotification } from "./android-notifications.ts";

const emulator = { name: "MausBot_Notification_Test", serial: "emulator-5582", adbPath: process.execPath, port: 15038 };
const key = "0|com.tinder|7|message|12345";
const record = (channel: string, postedAt: number, flags = "AUTO_CANCEL", recordKey = key) => [
  `NotificationRecord(0x12345678: pkg=com.tinder user=UserHandle{0} id=7 tag=message importance=3 key=${recordKey}: Notification(channel=${channel} flags=${flags} category=msg))`,
  `  flags=${flags}`,
  "  notification=",
  "    extras={",
  "        android.title=String (Alex)",
  "        android.text=String (Private message body)",
  "    }",
  `  mUpdateTimeMs=${postedAt}`,
].join("\n");

describe("Tinder notification records", () => {
  it("uses Android's notification revision and keeps the title as a hint", () => {
    const first = parseTinderMessageNotification(key, record("MESSAGES", 1_000));
    const later = parseTinderMessageNotification(key, record("MESSAGES", 1_001));
    expect(first).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), postedAt: 1_000, title: "Alex" });
    expect(later?.id).not.toBe(first?.id);
  });

  it("ignores other packages, channels, stale lookups and summary notifications", () => {
    expect(parseTinderMessageNotification(key, record("MATCHES", 1_000))).toBeNull();
    expect(parseTinderMessageNotification(key, record("MESSAGE_LIKES", 1_000))).toBeNull();
    expect(parseTinderMessageNotification(key, record("MESSAGES", 1_000, "AUTO_CANCEL|GROUP_SUMMARY"))).toBeNull();
    expect(parseTinderMessageNotification(key, record("MESSAGES", 1_000, "0x210"))).toBeNull();
    expect(parseTinderMessageNotification(key, record("MESSAGES", 1_000, "AUTO_CANCEL", "0|com.tinder|8|message|12345"))).toBeNull();
    expect(parseTinderMessageNotification("0|com.other|7|message|12345", record("MESSAGES", 1_000))).toBeNull();
  });
});

function harness() {
  const assigned = (botId: string): AndroidMessageTarget => ({ botId, emulator, hookId: tinderMessageHookId(botId, emulator) });
  let target: AndroidMessageTarget | null = assigned("bot");
  const read = vi.fn(async (_emulator: typeof emulator): Promise<TinderMessageNotification[] | null> => []);
  const enqueue = vi.fn();
  const cancelQueued = vi.fn();
  return {
    watcher: createAndroidMessageWatcher({ targets: () => target ? [target] : [], enqueue, cancelQueued,
      async read([active]) {
        const messages = await read(active.emulator);
        return messages ? new Map([[active.hookId, messages]]) : new Map();
      },
    }),
    read, enqueue, cancelQueued, assign: (botId?: string) => { target = botId ? assigned(botId) : null; },
  };
}

describe("Tinder notification watcher", () => {
  const earlier = { id: "existing", postedAt: 1_000 };
  const message = { id: "message", postedAt: 2_000, title: "Alex" };
  const next = { id: "update", postedAt: 2_001, title: "Alex" };

  it("starts from the active notifications and queues each new update once", async () => {
    const { watcher, read, enqueue } = harness();
    read.mockResolvedValueOnce([earlier]);
    await watcher.poll();
    expect(enqueue).not.toHaveBeenCalled();
    read.mockResolvedValueOnce([earlier, message]).mockResolvedValueOnce([earlier, message]).mockResolvedValueOnce([next]);
    await watcher.poll();
    await watcher.poll();
    await watcher.poll();
    expect(enqueue.mock.calls.map(([, event]) => event)).toEqual([message, next]);
    expect(enqueue.mock.calls[0]?.[0].botId).toBe("bot");
  });

  it("retries a notification when the queue was unavailable, even after dismissal", async () => {
    const { watcher, read, enqueue } = harness();
    await watcher.poll();
    enqueue.mockImplementationOnce(() => { throw new Error("Queue busy"); });
    read.mockResolvedValueOnce([message]);
    await watcher.poll();
    await watcher.poll();
    expect(enqueue.mock.calls.map(([, event]) => event)).toEqual([message, message]);
  });

  it("drops snapshots in flight when the assigned bot changes", async () => {
    const { watcher, read, enqueue, cancelQueued, assign } = harness();
    await watcher.poll();
    let answer!: (events: TinderMessageNotification[]) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const waiting = watcher.poll();
    assign("new-bot");
    watcher.changed();
    answer([message]);
    await waiting;
    expect(cancelQueued).toHaveBeenCalledExactlyOnceWith(tinderMessageHookId("bot", emulator));
    expect(enqueue).not.toHaveBeenCalled();
    read.mockResolvedValueOnce([message]);
    await watcher.poll();
    read.mockResolvedValueOnce([next]);
    await watcher.poll();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ botId: "new-bot" }), next);
  });
});
