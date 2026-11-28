import { isAbsolute, join } from "node:path";

import type { McpServerSpec } from "../contracts.ts";

export type Avd = { name: string; serial: string };
export type AndroidEmulator = Avd & { adbPath: string; port: number };

export function parseAvd(name: string, serial: string): Avd | null {
  return /^[\w.-]{1,64}$/.test(name) && /^emulator-\d{4,5}$/.test(serial) ? { name, serial } : null;
}

export function parseAndroidEmulator(name: string, serial: string, adbPath: string, port: number): AndroidEmulator | null {
  const avd = parseAvd(name, serial);
  return avd && isAbsolute(adbPath) && Number.isInteger(port) && port > 0 && port <= 65_535
    ? { ...avd, adbPath, port } : null;
}

export function configuredAndroidEmulator(spec: McpServerSpec | undefined): AndroidEmulator | null {
  if (!spec || "url" in spec || spec.args?.length !== 4) return null;
  const [script, flag, name, serial] = spec.args;
  if (!/(?:^|[\\/])phone-proxy\.[jt]s$/.test(script) || flag !== "--avd") return null;
  const sdk = spec.env?.ANDROID_HOME;
  const port = /^tcp:127\.0\.0\.1:(\d{1,5})$/.exec(spec.env?.ADB_SERVER_SOCKET ?? "")?.[1];
  if (!sdk || !isAbsolute(sdk) || !port) return null;
  return parseAndroidEmulator(name, serial, join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb"), Number(port));
}

export const emulatorKey = (emulator: AndroidEmulator | null) => emulator && JSON.stringify(emulator);

export const emulatorAdbArgs = (emulator: AndroidEmulator) => ["-H", "127.0.0.1", "-P", String(emulator.port)];

export async function emulatorTransport(run: (args: string[]) => Promise<string>, avd: Avd): Promise<{ id: string; model: string } | null> {
  const devices = (await run(["devices", "-l"])).split(/\r?\n/);
  const row = devices.map((line) => line.trim().split(/\s+/)).find(([serial, state]) => serial === avd.serial && state === "device");
  const transport = row?.find((field) => /^transport_id:\d+$/.test(field))?.slice("transport_id:".length);
  if (!transport) return null;
  // Security: the AVD name identifies the guest, and the transport identifies this connection even if its port is reused.
  const properties = await run(["-t", transport, "shell", "getprop ro.boot.qemu.avd_name && getprop sys.boot_completed"]);
  const [name, booted] = properties.trim().split(/\r?\n/);
  const model = row?.find((field) => field.startsWith("model:"))?.slice("model:".length).replaceAll("_", " ") || avd.name;
  return name === avd.name && booted === "1" ? { id: transport, model } : null;
}
