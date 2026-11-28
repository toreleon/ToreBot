import { z } from "zod";

import type { PhoneUseBinding, PhoneUseConfig, PhoneUseDevice } from "../../shared/phone-use.ts";
import { parseAndroidEmulator } from "./emulator.ts";

const id = z.string().regex(/^[\w-]{1,80}$/);
const packageName = z.string().max(160).regex(/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/);
export const phoneAppScope = z.object({ packageName, androidUser: z.number().int().min(0).max(9999) });
const launchUrl = z.string().max(2048).refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !/\s/.test(value);
});
const binding = phoneAppScope.extend({
  deviceId: id,
  label: z.string().trim().min(1).max(80),
  mode: z.enum(["person", "interactive", "agent"]),
  launchUrl: launchUrl.optional(),
  display: z.literal("virtual").optional(),
  fallbackDeviceId: id.optional(),
  account: z.string().trim().min(1).max(120).optional(),
  notificationChannels: z.array(z.string().min(1).max(80)).max(24).optional(),
  recordProfiles: z.boolean().optional(),
  autoSaveProfile: z.boolean().optional(),
}).strict();

const device = z.object({ name: z.string(), serial: z.string(), adbPath: z.string(), port: z.number(),
  maxVirtualDisplays: z.number().int().min(1).max(3).optional(),
  serviceUnit: z.string().max(160).regex(/^[A-Za-z0-9][\w.@-]*\.service$/).optional(),
}).strict();
const config = z.object({ devices: z.record(id, device), bindings: z.record(id, binding) }).strict();

export type PhoneAppScope = z.infer<typeof phoneAppScope>;
export type PhoneDeviceTarget = { deviceId: string; emulator: PhoneUseDevice };
export type PhoneUseTarget = PhoneDeviceTarget & { app?: PhoneUseBinding; fallback?: PhoneDeviceTarget };

export function readPhoneUse(value: unknown): PhoneUseConfig | null {
  const parsed = config.safeParse(value);
  if (!parsed.success) return null;
  const seen = new Set<string>();
  for (const { name, serial, adbPath, port } of Object.values(parsed.data.devices)) {
    const key = `${port}:${serial}`;
    if (seen.has(key) || !parseAndroidEmulator(name, serial, adbPath, port)) return null;
    seen.add(key);
  }
  const apps = new Set<string>();
  for (const app of Object.values(parsed.data.bindings)) {
    if (app.launchUrl && app.mode !== "person") return null;
    if (app.fallbackDeviceId && (app.display !== "virtual" || app.fallbackDeviceId === app.deviceId)) return null;
    for (const deviceId of [app.deviceId, ...(app.fallbackDeviceId ? [app.fallbackDeviceId] : [])]) {
      const key = JSON.stringify([deviceId, app.androidUser, app.packageName]);
      if (!Object.hasOwn(parsed.data.devices, deviceId) || apps.has(key)) return null;
      apps.add(key);
    }
  }
  return parsed.data;
}

export const phoneUseKey = (target: PhoneUseTarget | null) => target && JSON.stringify(target);
