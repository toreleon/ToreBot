import { z } from "zod";

import { foregroundApp, openBoundApp } from "../phone-screen/app-window.ts";
import { phoneAppScope } from "../phone-screen/phone-use-config.ts";
import type { OnDevice } from "./phone-proxy.ts";

const scope = phoneAppScope.extend({ deviceId: z.string(), botId: z.string(), generation: z.string(), label: z.string() });
export type PhoneToolApp = z.infer<typeof scope>;

export const readToolApp = (raw: string | undefined): PhoneToolApp | undefined => raw ? scope.parse(JSON.parse(raw)) : undefined;

export function requireAssignedApp(app: PhoneToolApp, name: unknown) {
  if (typeof name !== "string" || ![app.packageName, app.label].some((allowed) => name.trim().toLowerCase() === allowed.toLowerCase())) throw new Error(`This bot can open only ${app.label} (${app.packageName}).`);
}

export async function openAssignedApp(onDevice: OnDevice, serial: string, app: PhoneToolApp, name: unknown, displayId?: number) {
  requireAssignedApp(app, name);
  await openBoundApp(async (args) => (await onDevice(serial, args)).toString("utf8"), app, displayId);
  return `Opened ${app.label}.`;
}

const PHOTO_PICKER_PACKAGES = new Set(["com.google.android.providers.media.module", "com.android.providers.media.module",
  "com.google.android.documentsui", "com.android.documentsui"]);

export function restrictDevice(onDevice: OnDevice, app: PhoneToolApp, photoPicker: boolean, displayId?: number): OnDevice {
  return async (serial, args, binary) => {
    await requireAppWindow(async (command) => (await onDevice(serial, command)).toString("utf8"), app, displayId, photoPicker);
    return onDevice(serial, args, binary);
  };
}

export class PhoneAppNotFocused extends Error {}

export async function requireAppWindow(run: (args: string[]) => Promise<string>, app: PhoneToolApp, displayId?: number, photoPicker = false) {
  const active = await foregroundApp(run, displayId);
  if (active?.androidUser !== app.androidUser ||
      (active.packageName !== app.packageName && !(photoPicker && PHOTO_PICKER_PACKAGES.has(active.packageName)))) {
    throw new PhoneAppNotFocused(`Open ${app.label} on this Phone, then read the screen again.`);
  }
  return active;
}

export function displayCommands(onDevice: OnDevice, id: number): OnDevice {
  return (serial, args, binary) => {
    if (args[0] === "shell" && args[1] === "input") args = [...args.slice(0, 2), "-d", String(id), ...args.slice(2)];
    if (args[0] === "shell" && args[1] === "wm" && args[2] === "size") args = [...args, "-d", String(id)];
    return onDevice(serial, args, binary);
  };
}
