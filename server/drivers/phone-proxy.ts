import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir } from "node:os";

import { PHONE_STEP_TOOLS, type PhoneStepTool } from "../../shared/phone-steps.ts";
import { ANDROID_EMULATOR_APP, ANDROID_EMULATOR_BROKER, ANDROID_EMULATOR_CLAIM, ANDROID_EMULATOR_DATA_DIR, ANDROID_EMULATOR_NOTIFICATION_REVIEW, ANDROID_PROFILE_VIEW, ANDROID_TINDER_CHAT, ANDROID_TINDER_PROFILE, TINDER_AUTO_SAVE_PROFILE, TINDER_PROFILE_WORKSPACE, type AndroidEmulatorClaim } from "../../shared/android-emulator.ts";
import { CONTROL_ACT_WITHIN_MS, CONTROL_WAIT_MS } from "../control-client.ts";
import { MCP_CONTEXT_ONLY_IMAGES } from "../mcp-tool-images.ts";
import { emulatorAdbArgs, emulatorTransport, parseAndroidEmulator, parseAvd, type AndroidEmulator, type Avd } from "../phone-screen/emulator.ts";
import { openNativeProfileReader } from "../phone-screen/native-profile-reader.ts";
import { openPhoneSendJournal } from "../phone-screen/phone-send-journal.ts";
import { ensureScrcpyServer } from "../phone-screen/scrcpy-server-file.ts";
import { control, textMessage } from "../phone-screen/scrcpy-wire.ts";
import { openPhoneSession } from "../phone-screen/session.ts";
import { manageTinderChat, TINDER_CHAT_ACTIONS, TINDER_DRAFT_LIMIT } from "../phone-screen/tinder-chat.ts";
import { manageTinderProfile, tinderProfileTool } from "../phone-screen/tinder-own-profile.ts";
import { tinderPhotoUpload } from "../phone-screen/tinder-photo-upload.ts";
import { readTinderProfile, readTinderProfileImages, saveTinderProfile, visibleTinderProfile } from "../phone-screen/tinder-profile.ts";
import { callManagedPhone, runPhoneMcp } from "./phone-proxy-mcp.ts";
import { displayCommands, openAssignedApp, readToolApp, restrictDevice, type PhoneToolApp } from "./phone-use-app.ts";

type Json = Record<string, unknown>;
type Device = { serial: string; state: string; model: string; connection: "usb" | "network" | "emulator" };
export type UiNode = {
  text: string;
  description: string;
  id: string;
  className: string;
  packageName?: string;
  password?: boolean;
  scrollable?: boolean;
  clickable?: boolean;
  focused?: boolean;
  disabled?: boolean;
  bounds: [number, number, number, number];
  parent?: UiNode;
};
export type ClaimOutcome = { ok: true } | { ok: false; message: string };
/** `midCall`: the call has already claimed the phone once, so it has no time left to wait for a person to hand it back. */
export type EnsureClaim = (midCall?: boolean, tool?: string) => Promise<ClaimOutcome>;
type Adb = typeof runAdb;
export type OnDevice = (serial: string, args: string[], binary?: boolean) => Promise<Buffer>;
export type PhoneToolDisplay = { id: number; read(): Promise<UiNode[]>; screenshot(png: boolean): Promise<Buffer>; paste(text: string): Promise<void> };
type ManagedToolContext = { dataDir: string; display?: PhoneToolDisplay; paste?: PhoneToolDisplay["paste"]; env?: NodeJS.ProcessEnv; submittedPhotos?: Set<string> };

const MAX_ADB_OUTPUT = 16 * 1024 * 1024;
const PHONE_BUSY_TEXT = "Another thread is using the phone. This call was not performed. Pause phone work until that thread finishes, then read the screen again before acting.";
const PHONE_PERSON_TEXT = "A person has taken control of the phone, so this call was NOT performed. Do not act until they hand it back. " +
  `To wait, call read_screen: each phone call waits up to ${CONTROL_WAIT_MS / 1000} seconds and returns as soon as they hand the phone back. ` +
  "Meanwhile you may work on anything that does not need the phone.";
const PHONE_HANDED_BACK_TEXT = "The person has handed the phone back. This call was NOT performed: the screen may have changed. Call read_screen, then continue the task.";
const EMULATOR_PERSON_TEXT = "A person took control during this call. This action was not performed. Call read_screen to take control again and see the current screen.";
const EMULATOR_HANDED_BACK_TEXT = "The emulator is back under agent control. This action was not performed because the screen may have changed. Call read_screen before continuing.";
const PHONE_WAITED_TEXT = "The phone is free now, but this call had to wait for it, so it was NOT performed. " +
  "Call again: the next call goes through at once. If you meant to tap or type from an earlier read_screen, call read_screen again first: the screen may have changed while you waited.";
/** Past the harness's longest answer, so a claim it still legitimately holds is never cut off. */
const CLAIM_TIMEOUT_MS = CONTROL_WAIT_MS + 10_000;
const PACKAGE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const COMPONENT = /^([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\/\S+$/;
const SAFE_TEXT = /^[A-Za-z0-9 _.,@-]+$/;
const ADB_KEYBOARD = "com.android.adbkeyboard/.AdbIME";
// `adb shell` hands its arguments to the phone's shell as one line, so a keyboard id is sent back only when that shell reads each character of it literally.
const SAFE_KEYBOARD_ID = /^[\w.]+\/[\w.]+$/;
const KEYCODES: Record<string, string> = {
  back: "KEYCODE_BACK",
  delete: "KEYCODE_DEL",
  down: "KEYCODE_DPAD_DOWN",
  enter: "KEYCODE_ENTER",
  escape: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  left: "KEYCODE_DPAD_LEFT",
  recent: "KEYCODE_APP_SWITCH",
  return: "KEYCODE_ENTER",
  right: "KEYCODE_DPAD_RIGHT",
  sleep: "KEYCODE_SLEEP",
  space: "KEYCODE_SPACE",
  tab: "KEYCODE_TAB",
  up: "KEYCODE_DPAD_UP",
  wakeup: "KEYCODE_WAKEUP",
};
const KNOWN_PACKAGES: Record<string, string> = {
  googleplay: "com.android.vending",
  googleplaystore: "com.android.vending",
  playstore: "com.android.vending",
  skyscanner: "net.skyscanner.android.main",
  uber: "com.ubercab",
};

function executableName(platform = process.platform) {
  return platform === "win32" ? "adb.exe" : "adb";
}

export function resolveAdbPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const executable = executableName(platform);
  const home = homedir();
  const candidates = [
    env.OMB_ADB_PATH,
    env.OMB_RESOURCES_PATH && join(env.OMB_RESOURCES_PATH, "android-platform-tools", platform, executable),
    env.ANDROID_HOME && join(env.ANDROID_HOME, "platform-tools", executable),
    ...(env.PATH ?? "").split(delimiter).map((entry) => entry && join(entry, executable)),
    platform === "darwin" && join(home, "Library/Android/sdk/platform-tools/adb"),
    platform === "darwin" && "/opt/homebrew/bin/adb",
    platform === "darwin" && "/usr/local/bin/adb",
    platform === "linux" && join(home, "Android/Sdk/platform-tools/adb"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export async function runPhoneAdb(args: string[], options: { binary?: boolean; timeoutMs?: number } = {}, adb = resolveAdbPath()): Promise<Buffer> {
  if (!adb) throw new Error("Android platform tools are unavailable. Reopen OpenMausBot or install adb.");
  return new Promise((resolve, reject) => {
    const child = spawn(adb, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("The Android device command timed out"));
    }, options.timeoutMs ?? 12_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ADB_OUTPUT) child.kill();
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (size > MAX_ADB_OUTPUT) return reject(new Error("The Android device returned too much data"));
      if (code !== 0) return reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || `adb exited ${code}`));
      resolve(Buffer.concat(stdout));
    });
  });
}

const runAdb = runPhoneAdb;

export function parseDevices(output: string): Device[] {
  const devices: Device[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices attached") || line.startsWith("* daemon")) continue;
    const [serial, state, ...fields] = line.split(/\s+/);
    if (!serial || !state) continue;
    const connection = serial.startsWith("emulator-")
      ? "emulator"
      : serial.includes(":") || serial.startsWith("adb-")
        ? "network"
        : "usb";
    const properties = Object.fromEntries(fields.flatMap((field) => {
      const split = field.indexOf(":");
      return split > 0 ? [[field.slice(0, split), field.slice(split + 1)]] : [];
    }));
    devices.push({
      serial,
      state,
      connection,
      model: String(properties.model ?? properties.product ?? "Android device").replaceAll("_", " "),
    });
  }
  return devices;
}

async function usbDevices(adb: Adb) {
  if (!resolveAdbPath()) return [];
  return parseDevices((await adb(["devices", "-l"])).toString("utf8")).filter((device) => device.connection === "usb");
}

async function readySerial(adb: Adb, requested: unknown): Promise<string> {
  const devices = await usbDevices(adb);
  const serial = typeof requested === "string" && requested ? requested : process.env.PH_ANDROID_SERIAL;
  const candidates = serial ? devices.filter((device) => device.serial === serial) : devices;
  if (!candidates.length) throw new Error("No physical USB Android device is connected");
  if (candidates.length > 1 && !serial) throw new Error("Multiple USB Android devices are connected; pass serial");
  const device = candidates[0];
  if (device.state === "unauthorized") throw new Error("Unlock the phone and accept Allow USB debugging");
  if (device.state !== "device") throw new Error(`The Android device is ${device.state}`);
  return device.serial;
}

async function checkPhoneClaim(ensureClaim: EnsureClaim): Promise<void> {
  const claim = await ensureClaim(true);
  if (!claim.ok) throw new Error(claim.message);
}

// A call runs several commands and a person may take the phone between two of them, so each one asks again.
const claimedDevice = (ensureClaim: EnsureClaim, adb: Adb, target: string[]): OnDevice => async (_serial, args, binary = false) => {
  await checkPhoneClaim(ensureClaim);
  return adb([...target, ...args], { binary });
};

type Shell = (...command: string[]) => Promise<string>;
const deviceShell = (onDevice: OnDevice, serial: string): Shell => async (...command) => (await onDevice(serial, ["shell", ...command])).toString("utf8");

const NO_FIELD_TEXT = "No text field is taking input, so nothing was cleared or typed. Tap the field first, then call type_text again.";
// `dumpsys input_method` prints the current keyboard's own state under a header that names it (seen on Android 9).
const adbKeyboardShown = (inputState: string) =>
  /\bmIsInputViewShown=(\w+)/.exec(inputState.split("Input method service state for com.android.adbkeyboard.AdbIME@")[1]?.split("Input method service state for ")[0] ?? "")?.[1] === "true";
// The same output says `mInputShown=false` until a field's keyboard is up, 0.5 to 0.8 s after the tap on Android 9.
const noKeyboardUp = (inputState: string) => /\bmInputShown=false\b/.test(inputState);

async function waitForInputState(shell: Shell, ready: (inputState: string) => boolean): Promise<void> {
  for (let read = 1; !ready(await shell("dumpsys", "input_method")); read += 1) {
    if (read === 10) throw new Error(NO_FIELD_TEXT);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export async function typePhoneText(shell: Shell, text: string, clear = false, unclaimed: Shell = shell, paste?: PhoneToolDisplay["paste"]): Promise<string> {
  if (!text || [...text].length > 256) throw new Error("Android text must be 1 to 256 characters");
  if (!clear && SAFE_TEXT.test(text)) {
    await shell("input", "text", text.replaceAll(" ", "%s"));
    return "Typed text into the focused Android field";
  }
  if (paste) {
    if (clear) await shell("input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A");
    await paste(text);
    return "Typed text into the focused Android field";
  }
  const keyboard = (await shell("settings", "get", "secure", "default_input_method")).trim();
  if (keyboard === ADB_KEYBOARD) return sendThroughAdbKeyboard(shell, text, clear);
  const switchedOn = (await shell("ime", "list", "-s")).split(/\s+/);
  if (!switchedOn.includes(ADB_KEYBOARD) || !switchedOn.includes(keyboard) || !SAFE_KEYBOARD_ID.test(keyboard)) {
    throw new Error(clear
      ? "A field can be cleared only when ADBKeyBoard (https://github.com/senzhk/ADBKeyBoard) is installed and switched on in the phone's keyboard list. Ask the person to set it up, or call type_text without clear and remove the old text with press delete."
      : "Only letters, digits, spaces and _.,@- can be typed until ADBKeyBoard (https://github.com/senzhk/ADBKeyBoard) is installed and switched on in the phone's keyboard list. Ask the person to set it up, or type only those characters.");
  }
  // A keyboard switch sent while a tapped field's keyboard is still coming up can leave the field with no keyboard at all (seen on Android 9).
  await waitForInputState(shell, (inputState) => !noKeyboardUp(inputState));
  // Known open risk: a proxy killed between the switch and the restore leaves the phone on ADBKeyBoard.
  try {
    await shell("ime", "set", ADB_KEYBOARD);
    // `ime set` returns before the keyboard is up (ADBKeyBoard took 0.2 to 0.4 s on Android 9), and it stays down while no field takes input.
    await waitForInputState(shell, adbKeyboardShown);
    return await sendThroughAdbKeyboard(shell, text, clear);
  } finally {
    await unclaimed("ime", "set", keyboard).catch(() => {
      throw new Error("The phone is still on ADBKeyBoard, which shows no keys. Tell the person to choose their keyboard again in the phone's settings, and call read_screen to see whether the text arrived.");
    });
  }
}

async function sendThroughAdbKeyboard(shell: Shell, text: string, clear: boolean): Promise<string> {
  // -p delivers each broadcast to ADBKeyBoard alone, not to any other app listening for the action.
  const toKeyboard = (action: string, ...extras: string[]) => shell("am", "broadcast", "-a", action, "-p", "com.android.adbkeyboard", ...extras);
  if (clear) {
    // ADBKeyBoard 2.0 and 2.1 crash on ADB_CLEAR_TEXT when the app in front has no field taking input. Android then dumps
    // that app's served input connection as null (named ...Wrapper before Android 13); a dump without the line is not refused.
    if (/\bmServedInputConnection(?:Wrapper)?=(\S+)/.exec(await shell("dumpsys", "input_method"))?.[1] === "null") {
      throw new Error(NO_FIELD_TEXT);
    }
    // A cleared field's text goes through ADBKeyBoard too, so the two arrive in order.
    await toKeyboard("ADB_CLEAR_TEXT");
  }
  // ADBKeyBoard reads msg as Base64 UTF-8; Base64 also keeps the text out of the device shell's syntax.
  await toKeyboard("ADB_INPUT_B64", "--es", "msg", Buffer.from(text, "utf8").toString("base64"));
  // ADBKeyBoard drops the text when no field has focus, and the broadcast reports success either way.
  return clear
    ? "Asked ADBKeyBoard to clear the field and sent the text. Use read_screen to check that the field holds only this text."
    : "Sent the text to ADBKeyBoard. Use read_screen to check that it reached the field.";
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function parseLaunchablePackages(output: string): string[] {
  const packages: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const match = COMPONENT.exec(raw.trim());
    if (match && !packages.includes(match[1])) packages.push(match[1]);
  }
  return packages;
}

export function findPackages(name: string, packages: string[]) {
  if (PACKAGE.test(name) && packages.includes(name)) return [name];
  const needle = normalize(name);
  const known = KNOWN_PACKAGES[needle];
  if (known && packages.includes(known)) return [known];
  if (needle.length < 4) return [];
  const ranked = [
    (token: string) => token === needle,
    (token: string) => token.startsWith(needle),
    (token: string) => token.includes(needle),
  ];
  for (const matches of ranked) {
    const found = packages.filter((pkg) => pkg.split(".").some((token) => matches(normalize(token))));
    if (found.length) return found;
  }
  return [];
}

export function launchTarget(name: string, packages: string[]) {
  const matches = findPackages(name, packages);
  if (matches.length === 1) return matches[0];
  throw new Error(matches.length
    ? `App name is ambiguous: ${matches.join(", ")}`
    : `No installed launchable app matches ${JSON.stringify(name)}. open_app knows English names and package names; call list_apps without a query and pass the package name.`);
}

async function launchablePackages(onDevice: OnDevice, serial: string) {
  const output = await onDevice(serial, [
    "shell", "cmd", "package", "query-activities", "--brief",
    "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER",
  ]);
  return parseLaunchablePackages(output.toString("utf8"));
}

const XML_ENTITIES = new Map([["quot", '"'], ["apos", "'"], ["lt", "<"], ["gt", ">"], ["amp", "&"]]);

function decodeXml(value: string) {
  return value.replace(/&(quot|apos|lt|gt|amp|#\d+|#x[0-9a-fA-F]+);/g, (entity, reference: string) => {
    const named = XML_ENTITIES.get(reference);
    if (named !== undefined) return named;
    const code = reference.startsWith("#x") ? Number.parseInt(reference.slice(2), 16) : Number(reference.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

export function parseUiNodes(xml: string, includeParents = false): UiNode[] {
  const nodes: UiNode[] = [];
  const parents: Array<UiNode | undefined> = [];
  for (const match of xml.matchAll(/<node\s+((?:"[^"]*"|[^">])*)>|<\/node\s*>/g)) {
    if (match[1] === undefined) {
      parents.pop();
      continue;
    }
    const attributes: Record<string, string> = {};
    for (const attribute of match[1].matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attributes[attribute[1]] = decodeXml(attribute[2]);
    }
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attributes.bounds ?? "");
    const parent = parents.at(-1);
    const node: UiNode | undefined = bounds ? {
      text: attributes.text ?? "",
      description: attributes["content-desc"] ?? "",
      id: attributes["resource-id"] ?? "",
      className: attributes.class ?? "",
      ...(attributes.package ? { packageName: attributes.package } : {}),
      ...(attributes.password === "true" ? { password: true } : {}),
      ...(includeParents && attributes.scrollable === "true" ? { scrollable: true } : {}),
      ...(includeParents && attributes.clickable === "true" ? { clickable: true } : {}),
      ...(includeParents && attributes.focused === "true" ? { focused: true } : {}),
      ...(includeParents && attributes.enabled === "false" ? { disabled: true } : {}),
      ...(parent ? { parent } : {}),
      bounds: [Number(bounds[1]), Number(bounds[2]), Number(bounds[3]), Number(bounds[4])],
    } : undefined;
    if (includeParents && !match[0].endsWith("/>")) parents.push(node ?? parent);
    if (node && (node.text || node.description || node.id || node.clickable)) nodes.push(node);
  }
  return nodes;
}

async function readScreenXml(onDevice: OnDevice, serial: string, remotePath = "/data/local/tmp/openmaus-window.xml") {
  const streamed = (await onDevice(serial, ["shell", "uiautomator", "dump", "/dev/tty"])).toString("utf8");
  const streamedStart = streamed.indexOf("<?xml");
  if (streamedStart >= 0) return streamed.slice(streamedStart);
  return readScreenFile(onDevice, serial, remotePath);
}

async function readScreenFile(onDevice: OnDevice, serial: string, remotePath: string) {
  const saved = (await onDevice(serial, ["shell", `rm -f ${remotePath}; uiautomator dump ${remotePath} >/dev/null && cat ${remotePath}; status=$?; rm -f ${remotePath}; exit $status`])).toString("utf8");
  const savedStart = saved.indexOf("<?xml");
  return savedStart >= 0 ? saved.slice(savedStart) : saved;
}

async function readNodes(onDevice: OnDevice, serial: string, app?: PhoneToolApp, display?: PhoneToolDisplay) {
  const nodes = display ? await display.read() : parseUiNodes(await readScreenXml(onDevice, serial), Boolean(app));
  return app ? nodes.filter((node) => node.packageName === app.packageName && !node.password) : nodes;
}

function nodeLines(nodes: UiNode[], withIds = false) {
  return nodes.slice(0, 250).map((node, index) => {
    const label = [node.text, node.description].filter(Boolean).join(" · ");
    return `${index}: ${JSON.stringify(label || node.id)}${withIds && label && node.id ? ` id=${node.id}` : ""} bounds=${node.bounds.join(",")} class=${node.className}`;
  }).join("\n") || "No accessible Android UI text is visible.";
}

const SINGLE_TOOLS = [
  { name: "status", description: "Check physical USB Android devices and USB-debugging authorization before any Android phone task.", inputSchema: { type: "object", properties: {} } },
  { name: "read_screen", description: "Read visible text, accessibility labels, resource ids, and pixel bounds from the connected Android screen. Use it before choosing what to act on. To act and see the result in one call, put the action and read_screen in one batch.", inputSchema: { type: "object", properties: { serial: { type: "string" } } } },
  { name: "screenshot", description: "Capture the connected Android screen when accessibility text is insufficient. Returns a PNG image.", inputSchema: { type: "object", properties: { serial: { type: "string" } } } },
  { name: "list_apps", description: "List installed launchable Android package names, optionally filtered by a human app name. Prefer open_app first.", inputSchema: { type: "object", properties: { query: { type: "string" }, serial: { type: "string" } } } },
  { name: "open_app", description: "Open an installed Android app directly by its English name, such as Uber or Skyscanner, or by its package name. Do not scan the app drawer first.", inputSchema: { type: "object", properties: { name: { type: "string" }, serial: { type: "string" } }, required: ["name"] } },
  { name: "tap_text", description: "Tap visible Android text or an accessibility label.", inputSchema: { type: "object", properties: { text: { type: "string" }, exact: { type: "boolean" }, index: { type: "integer", minimum: 0 }, serial: { type: "string" } }, required: ["text"] } },
  { name: "tap", description: "Tap Android screen pixel coordinates obtained from read_screen or screenshot. Add duration_ms to hold the tap; about 1000 is a long press.", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, duration_ms: { type: "integer" }, serial: { type: "string" } }, required: ["x", "y"] } },
  { name: "swipe", description: "Swipe the Android screen in a direction. By default the finger moves half the screen through the centre in 260 ms. To scroll a list, a pane or a picker wheel by a chosen amount, give x and y (where the finger starts), distance (pixels it moves) and duration_ms (longer is slower).", inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["up", "down", "left", "right"] }, x: { type: "number" }, y: { type: "number" }, distance: { type: "number" }, duration_ms: { type: "integer" }, serial: { type: "string" } }, required: ["direction"] } },
  { name: "type_text", description: "Type text into the focused Android field. Letters, digits, spaces and _.,@- always work; other text, such as Chinese, emoji or +, needs the ADBKeyBoard app switched on in the phone's keyboard list. Set clear to true to empty the field first, which also needs ADBKeyBoard. Never enter passwords or payment details. A one-time code only for a sign-in the person asked for, into the app it was sent for.", inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 256 }, clear: { type: "boolean" }, serial: { type: "string" } }, required: ["text"] } },
  { name: "press", description: "Press an Android navigation or keyboard key. wakeup turns the screen on and sleep turns it off.", inputSchema: { type: "object", properties: { key: { type: "string", enum: Object.keys(KEYCODES) }, serial: { type: "string" } }, required: ["key"] } },
] as const;

const PROFILE_VIEW_TOOL = {
  name: ANDROID_PROFILE_VIEW,
  description: "Read the open Tinder profile's name, age, Looking For, About Me, Essentials, Lifestyle, Basics, and Interests in one JSON response. By default, the result includes cropped photos in carousel order and reports which pages were captured. Set include_images to false for text only. The tool can scroll within the profile and advance its photo carousel. Open a profile's details before calling.",
  inputSchema: { type: "object", properties: {
    serial: { type: "string" },
    include_images: { type: "boolean", default: true, description: "Include cropped images from the open profile's carousel." },
  } },
  annotations: { readOnlyHint: false, destructiveHint: false },
} as const;

const TINDER_CHAT_TOOL = {
  name: ANDROID_TINDER_CHAT,
  description: "Manage Tinder chats on the Phone. Use list for visible conversations and new matches, read for visible messages in the open chat or the exact name from the list, and draft to prepare a reply in the named composer. Use send when asked to send that reply, passing the same name and text as the draft.",
  inputSchema: { type: "object", properties: {
    action: { type: "string", enum: TINDER_CHAT_ACTIONS },
    serial: { type: "string" },
    name: { type: "string", description: "Exact match name from list. Required for draft and send." },
    text: { type: "string", maxLength: TINDER_DRAFT_LIMIT, description: "Exact reply text for draft and send." },
  }, required: ["action"] },
  annotations: { readOnlyHint: false, destructiveHint: false },
} as const;

const TINDER_NOTIFICATION_CHAT_TOOL = {
  ...TINDER_CHAT_TOOL,
  description: "List visible Tinder conversations or read the named conversation to review a new message notification.",
  inputSchema: { type: "object", properties: {
    action: { type: "string", enum: ["list", "read"] },
    serial: TINDER_CHAT_TOOL.inputSchema.properties.serial,
    name: { type: "string", description: "Exact match name from the Messages list." },
  }, required: ["action"] },
} as const;

const TINDER_NOTIFICATION_OPEN_TOOL = {
  name: "open_app",
  description: "Bring Tinder to the foreground on the assigned emulator.",
  inputSchema: { type: "object", properties: { name: { type: "string", enum: ["com.tinder"] } }, required: ["name"] },
} as const;

type StepAction = PhoneStepTool | "wait";
export type PhoneStep = Json & { action: StepAction };
type StepRule = { ok: (step: Json) => boolean; needs: string; example?: Json };
type FieldSchema = { type?: string; enum?: readonly string[]; [keyword: string]: unknown };

const STEP_ACTIONS: readonly StepAction[] = [...PHONE_STEP_TOOLS, "wait"];
const MAX_STEPS = 10;
const DEFAULT_WAIT_SECONDS = 2;
const MAX_WAIT_SECONDS = 60;
const STEP_FIELD_NOTES: Record<string, string> = {
  name: "the app's English name or package name",
  text: "the visible text to tap, or the text to type",
  exact: "true to match the whole text, not part of it",
  index: "which match of the text, from 0",
  x: "pixel x from read_screen or screenshot",
  y: "pixel y from read_screen or screenshot",
  direction: "which way to swipe",
  distance: "pixels the finger moves, 50 to 10000, default half the screen",
  duration_ms: "milliseconds a tap is held or a swipe takes, 50 to 2000; without it a tap is not held and a swipe takes 260",
  key: "the key to press",
  seconds: `how long to wait, 0 to ${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}`,
};
const STEP_EXAMPLES: Record<StepAction, Json> = {
  open_app: { action: "open_app", name: "Settings" },
  tap_text: { action: "tap_text", text: "Search" },
  tap: { action: "tap", x: 540, y: 1200 },
  swipe: { action: "swipe", direction: "up" },
  type_text: { action: "type_text", text: "iPad mini" },
  press: { action: "press", key: "enter" },
  read_screen: { action: "read_screen" },
  wait: { action: "wait", seconds: 3 },
};
const inPixels = (value: unknown) => Number.isFinite(value) && Number(value) >= 0 && Number(value) <= 10_000;
const given = (value: unknown) => value !== undefined && value !== null && value !== "";
const rounded = (value: unknown) => Math.round(toNumber(value));
const absentOrWithin = (value: unknown, min: number, max: number) => !given(value) || (rounded(value) >= min && rounded(value) <= max);
const DURATION_NEEDS = "duration_ms from 50 to 2000";
const HELD_TAP_EXAMPLE = { x: 540, y: 900, duration_ms: 1000 };
const durationOk = (args: Json) => absentOrWithin(args.duration_ms, 50, 2000);
const SWIPE_NEEDS = `x and y from 0 to 10000, distance from 50 to 10000 and ${DURATION_NEEDS}`;
const SWIPE_EXAMPLE = { direction: "up", x: 300, y: 1400, distance: 400, duration_ms: 800 };
const swipeFieldsOk = (args: Json) => absentOrWithin(args.x, 0, 10_000) && absentOrWithin(args.y, 0, 10_000) && absentOrWithin(args.distance, 50, 10_000) && durationOk(args);
const STEP_RULES: Partial<Record<StepAction, StepRule[]>> = {
  open_app: [{ ok: (step) => String(step.name).trim() !== "", needs: "name, an app's English name or package name" }],
  tap_text: [
    { ok: (step) => String(step.text).trim() !== "", needs: "text that is not blank" },
    { ok: (step) => step.index === undefined || (Number.isInteger(step.index) && Number(step.index) >= 0), needs: "index as a whole number from 0", example: { action: "tap_text", text: "Search", index: 1 } },
  ],
  tap: [
    { ok: (step) => inPixels(step.x) && inPixels(step.y), needs: "x and y from 0 to 10000" },
    { ok: durationOk, needs: DURATION_NEEDS, example: { action: "tap", ...HELD_TAP_EXAMPLE } },
  ],
  swipe: [{ ok: swipeFieldsOk, needs: SWIPE_NEEDS, example: { action: "swipe", ...SWIPE_EXAMPLE } }],
  type_text: [{ ok: (step) => [...String(step.text)].length <= 256, needs: "text of at most 256 characters" }],
  wait: [{ ok: (step) => step.seconds === undefined || Number(step.seconds) >= 0, needs: `seconds as a number from 0 to ${MAX_WAIT_SECONDS}` }],
};

function stepSchema(action: StepAction): { properties: Record<string, FieldSchema>; required?: readonly string[] } {
  if (action === "wait") return { properties: { seconds: { type: "number", minimum: 0 } } };
  return SINGLE_TOOLS.find((tool) => tool.name === action)!.inputSchema;
}

const stepFields = (action: StepAction) => Object.keys(stepSchema(action).properties).filter((field) => field !== "serial");
const fieldOwners = (field: string) => STEP_ACTIONS.filter((action) => stepFields(action).includes(field));

function stepProperties() {
  const properties: Record<string, FieldSchema> = {
    action: { type: "string", enum: STEP_ACTIONS, description: "What the step does: a phone tool's name, or wait." },
  };
  for (const action of STEP_ACTIONS) {
    for (const field of stepFields(action)) {
      const owners = fieldOwners(field).join(" and ");
      const note = STEP_FIELD_NOTES[field];
      properties[field] ??= { ...stepSchema(action).properties[field], description: note ? `${owners}: ${note}.` : owners };
    }
  }
  return properties;
}

const STEP_PROPERTIES = stepProperties();

const lower = (value: unknown) => String(value).toLowerCase();
const toNumber = (value: unknown) => (typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN);

function coerce(field: string, value: unknown): unknown {
  const { type, enum: choices } = STEP_PROPERTIES[field];
  if (type === "number" || type === "integer") return toNumber(value);
  if (type === "boolean") return value === "true" || value === "false" ? value === "true" : value;
  if (type === "string") return choices ? lower(value) : typeof value === "boolean" ? value : String(value);
  return value;
}

function typeRules(action: StepAction): StepRule[] {
  return stepFields(action).flatMap((field): StepRule[] => {
    const { type, enum: choices } = stepSchema(action).properties[field];
    if (type === "boolean") {
      return [{ ok: (step) => step[field] === undefined || typeof step[field] === "boolean", needs: `${field} as true or false`, example: { ...STEP_EXAMPLES[action], [field]: true } }];
    }
    if (choices) return [{ ok: (step) => step[field] === undefined || choices.includes(String(step[field])), needs: `${field} as one of ${choices.join(", ")}` }];
    if (type === "string") return [{ ok: (step) => step[field] === undefined || typeof step[field] === "string", needs: `${field} as a string, not true or false` }];
    return [];
  });
}

const BATCH_HINT = "To do several steps, or to act and then read the screen, in one call, use batch.";
const takesBatchHint = (name: string) => name !== "read_screen" && (PHONE_STEP_TOOLS as readonly string[]).includes(name);

export const TOOLS = [
  ...SINGLE_TOOLS.map((tool) => (takesBatchHint(tool.name) ? { ...tool, description: `${tool.description} ${BATCH_HINT}` } : tool)),
  {
    name: "batch",
    description: `Run up to ${MAX_STEPS} phone steps in order in one call. A step is one of open_app, tap_text, tap, swipe, type_text, press, read_screen or wait, with that tool's fields: {action, ...fields}. Add read_screen as the last step to see the result; the batch returns the screen only at a read_screen step. A wait step (0 to ${MAX_WAIT_SECONDS} s) gives content time to load. It stops at the first failing step. End a batch where the next screen is uncertain, such as after a step that may open a dialog, and read it before acting further. Example: {"steps":[{"action":"tap_text","text":"Search"},{"action":"type_text","text":"iPad mini"},{"action":"press","key":"enter"},{"action":"wait","seconds":3},{"action":"read_screen"}]}`,
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "array", maxItems: MAX_STEPS, items: { type: "object", properties: STEP_PROPERTIES, required: ["action"] } },
        serial: { type: "string" },
      },
      required: ["steps"],
    },
  },
] as const;

export type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError?: boolean; _meta?: Record<string, unknown> };
const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

const isStepAction = (value: unknown): value is StepAction => STEP_ACTIONS.includes(value as StepAction);
const refusal = (problem: string) => new Error(`${problem}. No step was performed.`);

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function parseSteps(raw: unknown): PhoneStep[] {
  const steps = parseJson(raw);
  if (!Array.isArray(steps) || !steps.length) {
    throw refusal(`steps needs a list of 1 to ${MAX_STEPS} steps, e.g. {"steps":[{"action":"tap_text","text":"Search"},{"action":"read_screen"}]}`);
  }
  if (steps.length > MAX_STEPS) throw refusal(`A batch runs at most ${MAX_STEPS} steps, not ${steps.length}; split them into several batches`);
  return steps.map((step, index) => parseStep(parseJson(step), index + 1));
}

function parseStep(raw: unknown, n: number): PhoneStep {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw refusal(`Step ${n} needs to be an object such as ${JSON.stringify(STEP_EXAMPLES.tap_text)}`);
  const { serial } = raw as Json;
  if (serial !== undefined && serial !== null && serial !== "") {
    const named = typeof serial === "string" || typeof serial === "number" ? String(serial) : "<serial>";
    throw refusal(`Step ${n} names a serial, but a batch runs on one phone; set serial once beside steps, e.g. ${JSON.stringify({ serial: named, steps: [STEP_EXAMPLES.read_screen] })}`);
  }
  const step: Json = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!Object.hasOwn(STEP_PROPERTIES, field) || value === null || value === "") continue;
    step[field] = typeof value === "object" ? value : coerce(field, value);
  }
  const { action } = step;
  if (action === "screenshot") throw refusal(`Step ${n}: screenshot returns an image and cannot be a batch step; use read_screen, or call screenshot after the batch`);
  if (action === "batch") throw refusal(`Step ${n}: a batch cannot be a batch step; put its steps in this list`);
  if (!isStepAction(action)) throw refusal(`Step ${n} needs an action from ${STEP_ACTIONS.join(", ")}, e.g. ${JSON.stringify(STEP_EXAMPLES.tap_text)}`);
  const example = JSON.stringify(STEP_EXAMPLES[action]);
  const foreign = Object.keys(step).find((field) => field !== "action" && !stepFields(action).includes(field));
  if (foreign === "seconds") {
    const seconds = Number.isFinite(step.seconds) && Number(step.seconds) >= 0 ? step.seconds : STEP_EXAMPLES.wait.seconds;
    throw refusal(`Step ${n} (${action}) does not take seconds; put a separate ${JSON.stringify({ action: "wait", seconds })} step after it`);
  }
  if (foreign) throw refusal(`Step ${n} (${action}) does not take ${foreign}, which belongs to ${fieldOwners(foreign).join(" or ")}; write it like ${example}`);
  const missing = (stepSchema(action).required ?? []).filter((field) => step[field] === undefined);
  if (missing.length) throw refusal(`Step ${n} (${action}) needs ${missing.join(" and ")}, e.g. ${example}`);
  const nested = Object.keys(step).find((field) => typeof step[field] === "object");
  if (nested) throw refusal(`Step ${n} (${action}) needs ${nested} as a single value, not a list or an object, e.g. ${example}`);
  const broken = [...(STEP_RULES[action] ?? []), ...typeRules(action)].find((rule) => !rule.ok(step));
  if (broken) throw refusal(`Step ${n} (${action}) needs ${broken.needs}, e.g. ${JSON.stringify(broken.example ?? STEP_EXAMPLES[action])}`);
  return { ...step, action };
}

// The harness reserves the phone per turn from the first real tool call. Retained MCP processes can
// outlive their turn, so every call revalidates the claim.
export function createPhoneClaim(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  managedEmulator = false,
): EnsureClaim {
  const url = env.OMB_HARNESS_URL?.trim();
  const token = (managedEmulator ? env.OMB_ANDROID_EMULATOR_TOKEN : env.OMB_PHONE_TOKEN)?.trim();
  if (!url || !token) {
    return managedEmulator
      ? async () => ({ ok: false, message: "OpenMausBot could not reserve the Android emulator. Start a new turn." })
      : freeClaim;
  }
  return async (midCall = false, tool) => {
    try {
      const asked = Date.now();
      const body: AndroidEmulatorClaim = { wait: midCall ? false : undefined, tool: managedEmulator ? tool : undefined };
      const response = await fetchImpl(new URL(managedEmulator ? ANDROID_EMULATOR_CLAIM : "/api/internal/phone/claim", url), {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
      });
      if (response.ok) {
        const freshView = managedEmulator && (tool === "open_app" || tool === "read_screen" || tool === "screenshot");
        return !freshView && Date.now() - asked > CONTROL_ACT_WITHIN_MS ? { ok: false, message: PHONE_WAITED_TEXT } : { ok: true };
      }
      if (response.status === 409) return { ok: false, message: PHONE_BUSY_TEXT };
      if (response.status === 423) {
        const reason = ((await response.json().catch(() => null)) as { reason?: unknown } | null)?.reason;
        if (reason === "person") return { ok: false, message: managedEmulator ? EMULATOR_PERSON_TEXT : PHONE_PERSON_TEXT };
        if (reason === "handed-back") return { ok: false, message: managedEmulator ? EMULATOR_HANDED_BACK_TEXT : PHONE_HANDED_BACK_TEXT };
      }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, message: "This turn no longer has phone access. Start a new turn to use the phone." };
      }
      return { ok: false, message: "OpenMausBot could not reserve the phone for this call. This call was not performed; try again, or start a new turn if it keeps failing." };
    } catch {
      return { ok: false, message: "OpenMausBot could not be reached to reserve the phone. This call was not performed; try again." };
    }
  };
}

async function wait(requested: unknown): Promise<string> {
  const seconds = Math.min(requested === undefined ? DEFAULT_WAIT_SECONDS : Number(requested), MAX_WAIT_SECONDS);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  return seconds < Number(requested) ? `Waited ${seconds} s (a wait is at most ${MAX_WAIT_SECONDS} s)` : `Waited ${seconds} s`;
}

const actOn = (onDevice: OnDevice, unclaimed: OnDevice, profileWorkspace?: string, app?: PhoneToolApp, launchDevice?: OnDevice, managed?: ManagedToolContext) => async (serial: string, { action, ...fields }: PhoneStep): Promise<string> => {
  const [first] = (await callToolOn(onDevice, unclaimed, serial, action, fields, profileWorkspace, app, launchDevice, managed)).content;
  return first.type === "text" ? first.text : "";
};

// Mid-batch, earlier steps did run, so a claim text's words that the call was not performed would be false.
const midBatchClaimReason = (message: string) => message.replace(/ This call was (?:not|NOT) performed[^.]*\.|, so (?:this call|it) was NOT performed/, "").replace(/\.$/, "");
// A step fails with a claim text when the phone is refused between two of its commands.
const reason = (problem: unknown) => midBatchClaimReason(problem instanceof Error ? problem.message : String(problem));
const EARLIER_AND_LATER_STEPS = "Steps before it were done; do not repeat them. Later steps were not performed.";

export async function runSteps(
  serial: string,
  steps: PhoneStep[],
  ensureClaim: EnsureClaim,
  perform: (serial: string, step: PhoneStep) => Promise<string>,
): Promise<ToolResult> {
  const lines: string[] = [];
  for (const [index, step] of steps.entries()) {
    const n = index + 1;
    // Stopping the turn revokes its phone claim while this process lives on, so each later step rechecks it.
    if (n > 1) {
      const claim = await ensureClaim(true);
      if (!claim.ok) return textResult([...lines, `Stopped before step ${n}: ${midBatchClaimReason(claim.message)}. ${EARLIER_AND_LATER_STEPS}`].join("\n"));
    }
    let output: string;
    try {
      output = step.action === "wait" ? await wait(step.seconds) : await perform(serial, step);
    } catch (error) {
      // An error flag leads models to redo the whole call, so it marks only a first-step failure, where no finished step is redone.
      return textResult([...lines, `Step ${n} failed: ${reason(error)}. Its effect is unknown; call read_screen or screenshot before trying it again. ${EARLIER_AND_LATER_STEPS}`].join("\n"), n === 1);
    }
    lines.push(step.action === "read_screen" ? `${n}. read_screen:\n${output}` : `${n}. ${step.action}: ${output}`);
  }
  return textResult(lines.join("\n"));
}

const freeClaim: EnsureClaim = async () => ({ ok: true });

const submittedTinderPhotos = new Set<string>();

async function callTool(name: string, args: Json, adb: Adb, ensureClaim: EnsureClaim, emulator?: Avd | AndroidEmulator, profileWorkspace?: string, app?: PhoneToolApp, managed?: ManagedToolContext): Promise<ToolResult> {
  const available = Boolean((emulator && "adbPath" in emulator ? emulator.adbPath : resolveAdbPath()));
  const transport = () => emulator && available ? emulatorTransport(async (argv) => (await adb(argv)).toString("utf8"), emulator) : null;
  if (name === "status") {
    const guest = await transport();
    const devices = emulator
      ? guest ? [{ serial: emulator.serial, state: "device", connection: "emulator", model: guest.model }] : []
      : await usbDevices(adb);
    return textResult(JSON.stringify({ available, devices, ...(emulator ? { avd: emulator.name } : {}) }, null, 2));
  }
  const steps = name === "batch" ? parseSteps(args.steps) : null;
  const serial = emulator?.serial ?? await readySerial(adb, args.serial);
  const guest = await transport();
  if (emulator && (!guest || (args.serial && args.serial !== serial))) {
    throw new Error(`Start the ${emulator.name} Android emulator and check its status.`);
  }
  const target = guest ? ["-t", guest.id] : ["-s", serial];
  const launchDevice = claimedDevice(ensureClaim, adb, target);
  const display = managed?.display;
  const guarded = app ? restrictDevice(launchDevice, app, app.packageName === "com.tinder" && name === ANDROID_TINDER_PROFILE && args.action === "add_photo", display?.id) : launchDevice;
  const onDevice = display ? displayCommands(guarded, display.id) : guarded;
  const capture = (png: boolean) => display ? display.screenshot(png) : onDevice(serial, ["exec-out", "screencap", ...(png ? ["-p"] : [])], true);
  if (name === ANDROID_PROFILE_VIEW) {
    if (!emulator || !("adbPath" in emulator)) throw new Error("The profile view needs a managed Android emulator.");
    const native = display ? undefined : await openNativeProfileReader({ adbPath: emulator.adbPath, adbArgs: [...emulatorAdbArgs(emulator), ...target],
      run: (command) => app ? onDevice(serial, command) : adb([...target, ...command]),
      checkClaim: () => checkPhoneClaim(ensureClaim) });
    const path = `/data/local/tmp/openmaus-view-${randomUUID()}.xml`;
    const read = display?.read ?? native?.read ?? (async () => parseUiNodes(await readScreenFile(onDevice, serial, path), true));
    const scroll = ([left, top, right, bottom]: UiNode["bounds"], direction: "forward" | "backward") => {
      const x = String(Math.round((left + right) / 2));
      const upper = String(Math.round(top + 0.28 * (bottom - top)));
      const lower = String(Math.round(top + 0.78 * (bottom - top)));
      const [from, to] = direction === "forward" ? [lower, upper] : [upper, lower];
      return onDevice(serial, ["shell", "input", "swipe", x, from, x, to, "650"]);
    };
    try {
      const media = args.include_images === false ? null : await readTinderProfileImages(read, scroll,
        ([x, y]) => onDevice(serial, ["shell", "input", "tap", String(x), String(y)]),
        () => capture(false));
      const profile = await readTinderProfile(read, scroll);
      if (media?.identity && (profile?.name !== media.identity.name || profile.age !== media.identity.age)) {
        throw new Error("The open Tinder profile changed while reading its details and photos.");
      }
      if (!media) return textResult(JSON.stringify({ profile }, null, 2));
      const pages = [...media.photos.keys()].sort((a, b) => a - b);
      const result = textResult(JSON.stringify({ profile, images: { pages, total: media.total } }, null, 2));
      for (const page of pages) {
        result.content.push({ type: "image", mimeType: "image/png", data: media.photos.get(page)!.toString("base64") });
      }
      return result;
    } finally {
      await native?.close();
    }
  }
  // Security: this sends a command without asking for the phone claim, so a person's hold does not stop it.
  // Only type_text's keyboard restore may use it: it puts back what that call changed.
  const unclaimed: OnDevice = (_serial, command) => adb([...target, ...command]);
  if (name === ANDROID_TINDER_CHAT || name === ANDROID_TINDER_PROFILE) {
    if (!emulator || !("adbPath" in emulator)) throw new Error("This Tinder tool needs a managed Android emulator.");
    const path = `/data/local/tmp/openmaus-view-${randomUUID()}.xml`;
    const screenData = managed?.dataDir ?? process.env[ANDROID_EMULATOR_DATA_DIR];
    const phone = {
      read: display?.read ?? (async () => parseUiNodes(await readScreenFile(onDevice, serial, path), true)),
      tap: ([x, y]: [number, number]) => onDevice(serial, ["shell", "input", "tap", String(x), String(y)]),
    };
    const typeWithScrcpy = async <T>(text: string, ready: () => Promise<unknown>, confirm: () => Promise<T>, clipboard = false) => {
      if (managed?.paste) {
        await ready();
        await managed.paste(text);
        return confirm();
      }
      if (!screenData || !isAbsolute(screenData)) throw new Error("The Android text input bridge is unavailable.");
      const session = await openPhoneSession({
        adbPath: emulator.adbPath, adbArgs: [...emulatorAdbArgs(emulator), ...target],
        serverFile: await ensureScrcpyServer(screenData),
      }, serial);
      try {
        session.onPacket(() => {});
        await ready();
        const claim = await ensureClaim(true);
        if (!claim.ok) throw new Error(claim.message);
        session.send(clipboard ? control.paste(text) : textMessage(text));
        return await confirm();
      } finally {
        await session.close();
      }
    };
    if (name === ANDROID_TINDER_PROFILE) {
      const { data, sources, image } = await manageTinderProfile(args, {
        ...phone,
        screenshot: () => capture(false),
        openTinder: () => callToolOn(onDevice, unclaimed, serial, "open_app", { name: "com.tinder" }, undefined, app, launchDevice, managed),
        selectBio: () => onDevice(serial, ["shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A"]),
        pasteBio: (text, ready, confirm) => typeWithScrcpy(text, ready, confirm, true),
        withPhoto: tinderPhotoUpload(managed?.submittedPhotos ?? submittedTinderPhotos, (command) => onDevice(serial, command), (command) => adb([...target, ...command]), managed?.env),
      });
      const response = textResult(JSON.stringify(data, null, 2));
      const images = image ? [image] : sources;
      if (images?.length) {
        if (!image) response._meta = { [MCP_CONTEXT_ONLY_IMAGES]: true };
        for (const png of images) response.content.push({ type: "image", mimeType: "image/png", data: png.toString("base64") });
      }
      return response;
    }
    const sends = app && screenData && isAbsolute(screenData) && args.action === "send"
      ? openPhoneSendJournal(screenData, JSON.stringify([app.botId, app.deviceId, app.androidUser]), app.generation) : undefined;
    try {
      const result = await manageTinderChat(args, {
        ...phone, sends,
        async typeDraft(text, ready, confirm) {
          if (!SAFE_TEXT.test(text) && screenData && isAbsolute(screenData)) return typeWithScrcpy(text, ready, confirm);
          await ready();
          await typePhoneText(deviceShell(onDevice, serial), text, false, deviceShell(unclaimed, serial));
          return confirm();
        },
      });
      return textResult(JSON.stringify(result, null, 2));
    } finally {
      sends?.close();
    }
  }
  if (steps) return runSteps(serial, steps, ensureClaim, actOn(onDevice, unclaimed, profileWorkspace, app, launchDevice, managed));
  return callToolOn(onDevice, unclaimed, serial, name, args, profileWorkspace, app, launchDevice, managed);
}

async function callToolOn(onDevice: OnDevice, unclaimed: OnDevice, serial: string, name: string, args: Json, profileWorkspace?: string, app?: PhoneToolApp, launchDevice = onDevice, managed?: ManagedToolContext): Promise<ToolResult> {
  const display = managed?.display;
  if (name === "read_screen") return textResult(nodeLines(await readNodes(onDevice, serial, app, display), Boolean(app)));
  if (name === "screenshot") {
    const png = display ? await display.screenshot(true) : await onDevice(serial, ["exec-out", "screencap", "-p"], true);
    if (!png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("Android returned an invalid screenshot");
    return { content: [{ type: "text", text: `Android screenshot from ${serial}` }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }] };
  }
  if (name === "list_apps") {
    if (app) throw new Error("This Phone tool is scoped to the assigned app.");
    const packages = await launchablePackages(onDevice, serial);
    const query = typeof args.query === "string" ? args.query : "";
    return textResult((query ? findPackages(query, packages) : packages).join("\n") || "No matching launchable app found");
  }
  if (name === "open_app") {
    if (app) return textResult(await openAssignedApp(launchDevice, serial, app, args.name, display?.id));
    const appName = String(args.name ?? "").trim();
    if (!appName) throw new Error("name is required");
    const target = launchTarget(appName, await launchablePackages(onDevice, serial));
    await onDevice(serial, ["shell", "monkey", "-p", target, "-c", "android.intent.category.LAUNCHER", "1"]);
    return textResult(`Opened ${appName} (${target})`);
  }
  if (name === "tap_text") {
    const query = String(args.text ?? "").trim().toLowerCase();
    if (!query) throw new Error("text is required");
    const exact = args.exact === true;
    const hits = (await readNodes(onDevice, serial, app, display)).filter((node) => {
      const labels = [node.text, node.description].filter(Boolean).map((value) => value.toLowerCase());
      return labels.some((label) => exact ? label === query : label.includes(query));
    });
    const index = Number.isInteger(args.index) ? Number(args.index) : 0;
    const hit = hits[index];
    if (!hit) throw new Error(`No visible Android text matches ${JSON.stringify(args.text)}`);
    const [x1, y1, x2, y2] = hit.bounds;
    await onDevice(serial, ["shell", "input", "tap", String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2))]);
    return textResult(`Tapped ${JSON.stringify(hit.text || hit.description)}`);
  }
  if (name === "tap") {
    const x = Number(args.x); const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10000 || y > 10000) throw new Error("Invalid Android coordinates");
    if (!durationOk(args)) throw new Error(`tap needs ${DURATION_NEEDS}, e.g. ${JSON.stringify(HELD_TAP_EXAMPLE)}`);
    const at = [String(Math.round(x)), String(Math.round(y))];
    const held = given(args.duration_ms) ? String(rounded(args.duration_ms)) : undefined;
    // Android's `input` has no touch long press: a swipe that ends where it starts holds the finger there (seen on Android 9).
    await onDevice(serial, ["shell", "input", ...(held ? ["swipe", ...at, ...at, held] : ["tap", ...at])]);
    return textResult(held ? `Pressed ${at.join(",")} for ${held} ms` : `Tapped ${at.join(",")}`);
  }
  if (name === "swipe") {
    const direction = String(args.direction ?? "");
    if (!swipeFieldsOk(args)) throw new Error(`swipe needs ${SWIPE_NEEDS}, e.g. ${JSON.stringify(SWIPE_EXAMPLE)}`);
    const size = (await onDevice(serial, ["shell", "wm", "size"])).toString("utf8");
    const match = /(\d+)x(\d+)/.exec(size);
    if (!match) throw new Error("Could not read Android screen size");
    const width = Number(match[1]); const height = Number(match[2]);
    const moves: Record<string, { x: number; y: number; dx: number; dy: number; distance: number }> = {
      up: { x: width / 2, y: height * 0.75, dx: 0, dy: -1, distance: height / 2 },
      down: { x: width / 2, y: height * 0.25, dx: 0, dy: 1, distance: height / 2 },
      left: { x: width * 0.75, y: height / 2, dx: -1, dy: 0, distance: width / 2 },
      right: { x: width * 0.25, y: height / 2, dx: 1, dy: 0, distance: width / 2 },
    };
    const move = Object.hasOwn(moves, direction) ? moves[direction] : undefined;
    if (!move) throw new Error("Invalid swipe direction");
    const or = (value: unknown, fallback: number) => (given(value) ? rounded(value) : fallback);
    const x = or(args.x, move.x); const y = or(args.y, move.y); const distance = or(args.distance, move.distance);
    const sent = [x, y, x + move.dx * distance, y + move.dy * distance, or(args.duration_ms, 260)].map((value) => String(Math.round(value)));
    const horizontal = direction === "left" || direction === "right";
    const nodes = profileWorkspace && horizontal ? await (display ? display.read()
      : readScreenXml(onDevice, serial, `/data/local/tmp/openmaus-profile-${randomUUID()}.xml`).then((xml) => parseUiNodes(xml, true))).catch(() => null) : undefined;
    const profile = nodes && visibleTinderProfile(nodes);
    const capturedAt = new Date().toISOString();
    await onDevice(serial, ["shell", "input", "swipe", ...sent]);
    const chosen = [args.x, args.y, args.distance, args.duration_ms].some(given);
    const result = chosen ? `Swiped from ${sent[0]},${sent[1]} to ${sent[2]},${sent[3]} in ${sent[4]} ms` : `Swiped ${direction}`;
    if (nodes === null) return textResult(`${result}. The screen could not be read for the Tinder profile log.`);
    if (!profile || !profileWorkspace || !horizontal) return textResult(result);
    try {
      const file = saveTinderProfile(profileWorkspace, profile, capturedAt, direction);
      return textResult(`${result}. Saved the visible Tinder profile to ${file}.`);
    } catch {
      return textResult(`${result}. The Tinder profile could not be saved.`);
    }
  }
  if (name === "type_text") return textResult(await typePhoneText(deviceShell(onDevice, serial), String(args.text ?? ""), args.clear === true, deviceShell(unclaimed, serial), managed?.paste));
  if (name === "press") {
    const key = String(args.key ?? "").toLowerCase();
    if (!Object.hasOwn(KEYCODES, key) || (display?.id && ["home", "recent", "sleep", "wakeup"].includes(key))) throw new Error("Unsupported Android key");
    await onDevice(serial, ["shell", "input", "keyevent", KEYCODES[key]]);
    return textResult(`Pressed ${key}`);
  }
  throw new Error(`Unknown phone tool: ${name}`);
}

export async function callPhoneTool(name: string, args: Json, ensureClaim: EnsureClaim, adb: Adb = runAdb, emulator?: Avd | AndroidEmulator, profileWorkspace?: string, app?: PhoneToolApp, managed?: ManagedToolContext): Promise<ToolResult> {
  if (app && app.packageName !== "com.tinder" && [ANDROID_PROFILE_VIEW, ANDROID_TINDER_CHAT, ANDROID_TINDER_PROFILE].includes(name)) {
    return textResult("This Phone tool belongs to another app.", true);
  }
  const tool = phoneClaimTool(name, args);
  const claim = emulator ? await ensureClaim(false, tool) : await ensureClaim();
  if (!claim.ok) return textResult(claim.message, true);
  try {
    return await callTool(name, args, adb, ensureClaim, emulator, profileWorkspace, app, managed);
  } catch (error) {
    return textResult(error instanceof Error ? error.message : String(error), true);
  }
}

export function phoneClaimTool(name: string, args: Json): string {
  const steps = name === "batch" ? parseJson(args.steps) : undefined;
  const first = Array.isArray(steps) ? (parseJson(steps[0]) as PhoneStep | undefined)?.action : undefined;
  return first === "open_app" || first === "read_screen" ? first : name;
}

function start(emulator?: Avd | AndroidEmulator) {
  const managed = emulator && "adbPath" in emulator ? emulator : null;
  const adb: Adb = managed ? (args, options) => runAdb([...emulatorAdbArgs(managed), ...args], options, managed.adbPath) : runAdb;
  const ensureClaim = emulator && !managed ? freeClaim : createPhoneClaim(process.env, fetch, Boolean(managed));
  const workspace = process.env[TINDER_PROFILE_WORKSPACE];
  const profileWorkspace = managed && workspace && isAbsolute(workspace) ? workspace : undefined;
  const app = managed ? readToolApp(process.env[ANDROID_EMULATOR_APP]) : undefined;
  const tinder = managed && (!app || app.packageName === "com.tinder");
  const review = managed && process.env[ANDROID_EMULATOR_NOTIFICATION_REVIEW] === "1";
  const broker = managed && app && process.env[ANDROID_EMULATOR_BROKER] === "1";
  const tools = review ? tinder ? [...TOOLS.filter((tool) => tool.name === "status"), TINDER_NOTIFICATION_OPEN_TOOL, TINDER_NOTIFICATION_CHAT_TOOL]
    : TOOLS.filter((tool) => ["status", "open_app", "read_screen"].includes(tool.name)) : [
    ...TOOLS.filter((tool) => !app || tool.name !== "list_apps"),
    ...(tinder ? [PROFILE_VIEW_TOOL, TINDER_CHAT_TOOL, tinderProfileTool(process.env[TINDER_AUTO_SAVE_PROFILE] === "1")] : []),
  ];
  runPhoneMcp({
    managed: Boolean(emulator), emulatorName: emulator?.name, tools, ensureClaim,
    instructions: app ? `Work in ${app.label} (${app.packageName}) on the assigned phone. Open the app and read its current screen before acting.`
      : emulator ? `Use these tools for ${emulator.name}. Read the current screen before acting. A person can sign in using Phone.` : undefined,
    call: (name, args, claim, signal) => broker ? callManagedPhone(name, args, signal) : callPhoneTool(name, args, claim, adb, emulator, profileWorkspace, app),
    validates: (name, args) => review && tinder && name === "open_app" && args.name !== "com.tinder"
      ? "Tinder notification review can open com.tinder."
      : review && tinder && name === ANDROID_TINDER_CHAT && args.action !== "list" && args.action !== "read"
        ? "Tinder notification review supports list and read." : undefined,
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && /phone-proxy\.(?:ts|js)$/.test(process.argv[1])) {
  const args = process.argv.slice(2);
  const [flag, name, serial, adbPath, port] = args;
  const avd = args.length === 3 && flag === "--avd" ? parseAvd(name, serial)
    : args.length === 5 && flag === "--managed-avd" ? parseAndroidEmulator(name, serial, adbPath, Number(port)) : null;
  if (args.length === 0) start();
  else if (avd) start(avd);
  else {
    process.stderr.write("Usage: phone-proxy [--avd <name> <emulator-serial>]\n");
    process.exitCode = 2;
  }
}
