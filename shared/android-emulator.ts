import type { PhoneUseAppStatus } from "./phone-use.ts";

export const ANDROID_EMULATOR_MCP = "android-emulator";
export const ANDROID_EMULATOR_CLAIM = "/api/internal/android-emulator/claim";
export const ANDROID_EMULATOR_TOOL = "/api/internal/android-emulator/tool";
export const ANDROID_EMULATOR_ROUTE = /^\/api\/bots\/([\w-]+)\/android-emulator(\/(?:stream|open|backup))?$/;
export const ANDROID_PROFILE_VIEW = "view_profile";
export const ANDROID_TINDER_CHAT = "tinder_chat";
export const ANDROID_TINDER_PROFILE = "tinder_profile";
export const ANDROID_TINDER_PROFILE_IMAGE = "/api/internal/android-emulator/tinder-profile/image";
export const ANDROID_EMULATOR_DATA_DIR = "OMB_ANDROID_EMULATOR_DATA_DIR";
export const ANDROID_EMULATOR_NOTIFICATION_REVIEW = "OMB_ANDROID_EMULATOR_NOTIFICATION_REVIEW";
export const ANDROID_EMULATOR_APP = "OMB_ANDROID_EMULATOR_APP";
export const ANDROID_EMULATOR_BROKER = "OMB_ANDROID_EMULATOR_BROKER";

/** Set to "1" in a bot's Android emulator MCP environment to record its Tinder swipes. */
export const RECORD_TINDER_PROFILES = "TINDER_RECORD_PROFILES";
export const TINDER_PROFILE_WORKSPACE = "OMB_TINDER_PROFILE_WORKSPACE";
/** Set to "1" in the assigned bot's Android MCP environment to queue new Tinder message notifications. */
export const TINDER_WAKE_ON_MESSAGES = "TINDER_WAKE_ON_MESSAGES";
/** Set to "1" in the assigned bot's Android MCP environment to apply requested Tinder profile optimizations in the same turn. */
export const TINDER_AUTO_SAVE_PROFILE = "TINDER_AUTO_SAVE_PROFILE";

/** The configured emulator's public state. A stopped emulator keeps its tab. */
export type AndroidEmulatorScreen = { name: string; ready: boolean; app?: PhoneUseAppStatus };
export type AndroidEmulatorSetup = { name: string; botId?: string; messageHook?: true; app?: string };

/** The active emulator tool's claim. A command within a call sends `wait: false` without a tool name. */
export type AndroidEmulatorClaim = { wait?: false; tool?: string };

export const androidEmulatorPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/android-emulator`;
