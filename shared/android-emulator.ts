import type { PhoneUseAppStatus } from "./phone-use.ts";

export const ANDROID_EMULATOR_MCP = "android-emulator";
export const ANDROID_EMULATOR_CLAIM = "/api/internal/android-emulator/claim";
export const ANDROID_EMULATOR_TOOL = "/api/internal/android-emulator/tool";
export const ANDROID_EMULATOR_ROUTE = /^\/api\/bots\/([\w-]+)\/android-emulator(\/(?:stream|open|backup))?$/;
export const ANDROID_EMULATOR_NOTIFICATION_REVIEW = "OMB_ANDROID_EMULATOR_NOTIFICATION_REVIEW";
export const ANDROID_EMULATOR_APP = "OMB_ANDROID_EMULATOR_APP";
export const ANDROID_EMULATOR_BROKER = "OMB_ANDROID_EMULATOR_BROKER";

/** The configured emulator's public state. A stopped emulator keeps its tab. */
export type AndroidEmulatorScreen = { name: string; ready: boolean; app?: PhoneUseAppStatus };
export type AndroidEmulatorSetup = { name: string; botId?: string; messageHook?: true; app?: string };

/** The active emulator tool's claim. A command within a call sends `wait: false` without a tool name. */
export type AndroidEmulatorClaim = { wait?: false; tool?: string };

export const androidEmulatorPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/android-emulator`;
