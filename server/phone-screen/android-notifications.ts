import { createHash } from "node:crypto";

import { emulatorAdbArgs, emulatorKey, emulatorTransport, type AndroidEmulator } from "./emulator.ts";
import { runAdb } from "./session.ts";

const TINDER_HOOK_PREFIX = "tinder-messages:";
const APP_HOOK_PREFIX = "android-app:";
const POLL_INTERVAL_MS = 3_000;
const MAX_RECENT = 256;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type NotificationSource = { packageName: string; androidUser: number; channels: readonly string[] };
export type AndroidMessageTarget = { hookId: string; botId: string; emulator: AndroidEmulator; source?: NotificationSource; label?: string };
export type AndroidNotification = { id: string; postedAt: number; title?: string };

export const tinderMessageHookId = (botId: string, emulator: AndroidEmulator) =>
  TINDER_HOOK_PREFIX + digest(JSON.stringify([botId, emulator]));
export const androidAppHookId = (key: string) => APP_HOOK_PREFIX + digest(key);
export const isAndroidNotificationHook = (hookId: string | undefined) =>
  hookId?.startsWith(TINDER_HOOK_PREFIX) === true || hookId?.startsWith(APP_HOOK_PREFIX) === true;
const TINDER: NotificationSource = { packageName: "com.tinder", androidUser: 0, channels: ["MESSAGES"] };

function sourceKey(key: string, source: NotificationSource): boolean {
  const prefix = `${source.androidUser}|${source.packageName}|`;
  return key.startsWith(prefix) && key.length > prefix.length && key.length <= 512 &&
    [...key].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);
}

// Android 16's cmd notification get dumps the NotificationRecord and its update timestamp.
export function parseAndroidNotification(key: string, dump: string, source: NotificationSource = TINDER): AndroidNotification | null {
  if (!sourceKey(key, source)) return null;
  const lines = dump.split(/\r?\n/);
  const heading = lines[0] ?? "";
  const marker = ` key=${key}: Notification(`;
  const start = heading.indexOf(marker);
  if (start < 0 || /^NotificationRecord\(0x[\da-f]+: pkg=([\w.]+) /i.exec(heading)?.[1] !== source.packageName) return null;
  const channel = /^channel=([^\s,)]+)/.exec(heading.slice(start + marker.length))?.[1];
  if (!channel || !source.channels.includes(channel)) return null;
  const flags = lines.find((line) => line.startsWith("  flags=")) ?? heading;
  const bits = Number.parseInt(/\bflags=0x([\da-f]+)/i.exec(flags)?.[1] ?? "0", 16);
  if (/\b(?:AUTO)?GROUP_SUMMARY\b/.test(flags) || (bits & 0x600) !== 0) return null;
  const updated = lines.findLast((line) => /^  mUpdateTimeMs=\d+$/.test(line));
  const postedAt = Number(updated?.slice("  mUpdateTimeMs=".length));
  if (!Number.isSafeInteger(postedAt) || postedAt <= 0) return null;
  const title = /^ {8}android\.title=(?:String|SpannableString) \(([^\r\n]+)\)$/m.exec(dump)?.[1]?.trim().slice(0, 120);
  return { id: digest(`${key}\0${postedAt}`), postedAt, ...(title ? { title } : {}) };
}

const shellWord = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function readDeviceNotifications(emulator: AndroidEmulator, targets: readonly AndroidMessageTarget[]) {
  const run = (args: string[]) => runAdb(emulator.adbPath, [...emulatorAdbArgs(emulator), ...args]);
  const transport = await emulatorTransport(run, emulator);
  if (!transport) return new Map<string, AndroidNotification[]>();
  const notify = (...args: string[]) => run(["-t", transport.id, "shell", "cmd", "notification", ...args]);
  const keys = [...new Set((await notify("list")).split(/\r?\n/).map((line) => line.trim()))];
  const messages = new Map(targets.map(({ hookId }) => [hookId, [] as AndroidNotification[]]));
  for (const key of keys) {
    const interested = targets.filter((target) => sourceKey(key, target.source ?? TINDER));
    if (!interested.length) continue;
    const dump = await notify("get", shellWord(key)).catch(() => "");
    for (const target of interested) {
      const message = parseAndroidNotification(key, dump, target.source);
      if (message) messages.get(target.hookId)!.push(message);
    }
  }
  for (const found of messages.values()) found.sort((a, b) => a.postedAt - b.postedAt);
  return messages;
}

export async function readAndroidNotifications(targets: readonly AndroidMessageTarget[]) {
  const devices = new Map<string, AndroidMessageTarget[]>();
  for (const target of targets) {
    const key = emulatorKey(target.emulator)!;
    const group = devices.get(key);
    if (group) group.push(target);
    else devices.set(key, [target]);
  }
  const batches = await Promise.all([...devices.values()].map((group) => readDeviceNotifications(group[0].emulator, group).catch(() => null)));
  return new Map(batches.flatMap((batch) => batch ? [...batch] : []));
}

export function createAndroidMessageWatcher(deps: {
  targets(): readonly AndroidMessageTarget[];
  enqueue(target: AndroidMessageTarget, message: AndroidNotification): void;
  cancelQueued(hookId: string): void;
  read?: typeof readAndroidNotifications;
  intervalMs?: number;
}) {
  const read = deps.read ?? readAndroidNotifications;
  type ActiveTarget = {
    target: AndroidMessageTarget;
    baseline: boolean;
    seen: Set<string>;
    pending: Map<string, AndroidNotification>;
  };
  const active = new Map<string, ActiveTarget>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;

  function refreshTargets() {
    const next = new Map(deps.targets().map((target) => [target.hookId, target]));
    for (const id of active.keys()) {
      if (next.has(id)) continue;
      active.delete(id);
      deps.cancelQueued(id);
    }
    for (const [id, target] of next) {
      if (!active.has(id)) active.set(id, { target, baseline: false, seen: new Set(), pending: new Map() });
    }
  }

  function deliver(current: ActiveTarget, messages: AndroidNotification[]) {
    for (const message of messages) {
      if (current.seen.has(message.id)) continue;
      if (current.pending.size >= MAX_RECENT) break;
      if (current.baseline) current.pending.set(message.id, message);
      current.seen.add(message.id);
    }
    current.baseline = true;
    for (const message of current.pending.values()) {
      try {
        deps.enqueue(current.target, message);
        current.pending.delete(message.id);
      } catch {
        break;
      }
    }
    const activeIds = new Set(messages.map((message) => message.id));
    for (const id of current.seen) {
      if (current.seen.size <= MAX_RECENT) break;
      if (!activeIds.has(id)) current.seen.delete(id);
    }
  }

  async function pollNow() {
    refreshTargets();
    const snapshot = [...active.values()];
    if (!snapshot.length) return;
    const batches = await read(snapshot.map(({ target }) => target));
    refreshTargets();
    for (const current of snapshot) {
      const id = current.target.hookId;
      const messages = batches.get(id);
      if (messages && active.get(id) === current) deliver(current, messages);
    }
  }

  const poll = () => running ??= pollNow().catch(() => {}).finally(() => { running = undefined; });

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void poll(), deps.intervalMs ?? POLL_INTERVAL_MS);
      timer.unref?.();
      void poll();
    },
    changed() {
      refreshTargets();
      if (timer) void poll();
    },
    poll,
    async stop() {
      clearInterval(timer);
      timer = undefined;
      active.clear();
      await running;
    },
  };
}
