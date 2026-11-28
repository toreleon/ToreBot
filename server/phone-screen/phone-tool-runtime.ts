import { setTimeout as delay } from "node:timers/promises";

import type { PhoneUseBinding, PhoneUseDevice } from "../../shared/phone-use.ts";
import { ANDROID_PROFILE_VIEW, ANDROID_TINDER_CHAT, ANDROID_TINDER_PROFILE } from "../../shared/android-emulator.ts";
import { TOOLS, type PhoneToolDisplay } from "../drivers/phone-proxy.ts";
import { PhoneAppNotFocused, requireAppWindow, type PhoneToolApp } from "../drivers/phone-use-app.ts";
import type { PhoneAppScope } from "./phone-use-config.ts";
import { findCaptureDisplay } from "./android-displays.ts";
import { readNativeDisplay } from "./native-profile-reader.ts";
import type { AndroidGuest, createPhoneDeviceIo } from "./phone-device-io.ts";
import { openPhoneSession, type PhoneSession } from "./session.ts";

export function phoneToolRefusal(name: string, args: Record<string, unknown>, app: PhoneUseBinding, review: boolean) {
  if (review) {
    if (name === "status" || name === "read_screen" || name === "open_app") return;
    if (app.packageName === "com.tinder" && name === ANDROID_TINDER_CHAT && (args.action === "list" || args.action === "read")) return;
    return "This notification review can only open and read the assigned app.";
  }
  if (name !== "list_apps" && TOOLS.some((tool) => tool.name === name)) return;
  if (app.packageName === "com.tinder" && [ANDROID_PROFILE_VIEW, ANDROID_TINDER_CHAT, ANDROID_TINDER_PROFILE].includes(name)) return;
  return "This tool is unavailable for the assigned app.";
}

export function phoneToolRuntime(deps: {
  emulator: PhoneUseDevice;
  guest: AndroidGuest;
  app: PhoneToolApp;
  io: ReturnType<typeof createPhoneDeviceIo>;
  serverFile: () => Promise<string>;
  displayId?: number;
  session?: PhoneSession;
  check(): Promise<void>;
  signal: AbortSignal;
  photoPicker: boolean;
}) {
  const { emulator, guest, app, displayId, signal, check } = deps;
  async function active() {
    signal.throwIfAborted();
    await check();
    const window = await requireAppWindow(async (args) => (await guest.run(args)).toString("utf8"), app, displayId, deps.photoPicker);
    await check();
    return window;
  }

  async function paste(text: string) {
    await active();
    const session = deps.session ?? await openPhoneSession({ adbPath: emulator.adbPath, adbArgs: guest.adbArgs,
      serverFile: await deps.serverFile() }, emulator.serial);
    if (!deps.session) session.onPacket(() => {});
    try { await deps.io.paste(session, guest, text, async () => { await active(); }, signal); }
    finally { if (!deps.session) await session.close(); }
  }

  async function inspect<T>(read: (window: PhoneAppScope) => Promise<T>) {
    let waitUntil: number | undefined;
    for (;;) {
      try {
        const result = await read(await active());
        await active();
        return result;
      } catch (error) {
        if (!displayId || !(error instanceof PhoneAppNotFocused)) throw error;
        waitUntil ??= Date.now() + 2_000;
        if (Date.now() >= waitUntil) throw error;
        await delay(200, undefined, { signal });
      }
    }
  }

  const display: PhoneToolDisplay | undefined = displayId === undefined ? undefined : {
    id: displayId,
    read() {
      return deps.io.readUi(() => inspect((window) =>
        readNativeDisplay((args) => guest.adb(["-t", guest.id, ...args], { timeoutMs: 26_000 }), { id: displayId, ...window })));
    },
    screenshot(png) {
      return inspect(async () => {
        const capture = displayId === 0 ? [] : ["-d", await findCaptureDisplay(guest.run, displayId)];
        await check();
        return guest.run(["exec-out", "screencap", ...(png ? ["-p"] : []), ...capture]);
      });
    },
    paste,
  };
  return { display, paste };
}
