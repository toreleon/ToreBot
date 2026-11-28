import { setTimeout as delay } from "node:timers/promises";

import type { PhoneUseDevice } from "../../shared/phone-use.ts";
import { runPhoneAdb } from "../drivers/phone-proxy.ts";
import { execCli } from "../procs.ts";
import { emulatorAdbArgs, emulatorTransport } from "./emulator.ts";
import type { PhoneSession } from "./session.ts";

const BOOT_TIMEOUT_MS = 70_000;
const DEVICE_IDLE_MS = 180_000;

export type AndroidGuest = NonNullable<Awaited<ReturnType<typeof connectPhoneGuest>>>;

export async function connectPhoneGuest(emulator: PhoneUseDevice) {
  const args = emulatorAdbArgs(emulator);
  const adb: typeof runPhoneAdb = (command, options) => runPhoneAdb([...args, ...command], {
    ...(command.includes("start") && command.includes("am") ? { timeoutMs: 38_000 } : {}), ...options,
  }, emulator.adbPath);
  const guest = await emulatorTransport(async (command) => (await adb(command)).toString("utf8"), emulator);
  if (!guest) return null;
  const adbArgs = [...args, "-t", guest.id];
  return { ...guest, adb, adbArgs, run: (command: string[]) => adb(["-t", guest.id, ...command]) };
}

function queue() {
  let tail = Promise.resolve();
  let size = 0;
  return async <T>(action: () => Promise<T>) => {
    if (size >= 48) throw new Error("The Android device already has too many pending operations.");
    size++;
    const work = tail.then(action);
    tail = work.then(() => {}, () => {});
    try { return await work; } finally { size--; }
  };
}

export function createPhoneDeviceIo() {
  const clipboard = queue();
  const readUi = queue();
  return {
    readUi,
    paste(session: PhoneSession, guest: AndroidGuest, text: string, check: () => Promise<void>, signal?: AbortSignal) {
      return clipboard(async () => {
        signal?.throwIfAborted();
        await check();
        await session.setClipboard(text, signal);
        await check();
        // The Android input shell command waits for key dispatch to finish unless passed --async.
        await guest.run(["shell", "input", "-d", String(session.displayId), "keyevent", "KEYCODE_PASTE"]);
      });
    },
  };
}

export type PhoneServiceAction = "start" | "stop" | "is-active";
export function phoneService(action: PhoneServiceAction, unit: string): Promise<boolean> {
  if (process.platform !== "linux") return Promise.resolve(false);
  return new Promise((resolve) => {
    execCli("systemctl", ["--user", action, ...(action === "start" ? ["--no-block"] : []), unit], { timeout: 8_000 }, (error) => resolve(!error));
  });
}

export function createOnDemandPhone(emulator: PhoneUseDevice, idle: () => boolean, service = phoneService, idleMs = DEVICE_IDLE_MS) {
  const lifetime = new AbortController();
  let held = false;
  let starting: Promise<AndroidGuest | null> | undefined;
  let stopping: Promise<boolean> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const connect = () => connectPhoneGuest(emulator).catch(() => null);

  const stop = async () => {
    clearTimeout(timer);
    if (!held || !emulator.serviceUnit) return;
    held = false;
    const work = stopping = service("stop", emulator.serviceUnit);
    try {
      if (!await work) held = true;
    } finally {
      stopping = undefined;
      if (held && !lifetime.signal.aborted) used();
    }
  };

  function used() {
    clearTimeout(timer);
    if (!held) return;
    timer = setTimeout(() => { if (idle() && !starting) void stop(); else used(); }, idleMs);
    timer.unref();
  }

  async function start() {
    const unit = emulator.serviceUnit;
    if (!unit || lifetime.signal.aborted) return null;
    if (!await service("is-active", unit)) {
      if (lifetime.signal.aborted || !await service("start", unit)) return null;
      held = true;
    }
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!lifetime.signal.aborted && Date.now() < deadline) {
      const guest = await connect();
      if (guest) return guest;
      await delay(500, undefined, { signal: lifetime.signal }).catch(() => {});
    }
    return null;
  }

  return {
    get starting() { return Boolean(starting); },
    connect,
    async open() {
      if (stopping) await stopping;
      if (lifetime.signal.aborted) return null;
      const existing = await connect();
      if (existing || !emulator.serviceUnit) { used(); return existing; }
      if (!starting) starting = start().finally(() => { starting = undefined; used(); });
      return starting;
    },
    used,
    async close() { lifetime.abort(); await starting; await stopping; await stop(); },
  };
}
