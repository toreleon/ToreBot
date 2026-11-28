export type PhoneUseMode = "person" | "interactive" | "agent";

export interface PhoneUseDevice {
  name: string;
  serial: string;
  adbPath: string;
  port: number;
  /** Maximum number of virtual displays that can open on this device. Defaults to two. */
  maxVirtualDisplays?: number;
  /** A local systemd user service that starts this device when Phone asks for it. */
  serviceUnit?: string;
}

export interface PhoneUseBinding {
  deviceId: string;
  packageName: string;
  label: string;
  androidUser: number;
  mode: PhoneUseMode;
  /** An HTTPS page to open in this Android app during manual control. */
  launchUrl?: string;
  /** Run the assigned app on a dedicated screen within this Android device. */
  display?: "virtual";
  /** Another device the workspace owner can select for this app in Phone. */
  fallbackDeviceId?: string;
  account?: string;
  notificationChannels?: string[];
  recordProfiles?: boolean;
  autoSaveProfile?: boolean;
}

/** Local Android inventory and the app assigned to each bot ID. */
export interface PhoneUseConfig {
  devices: Record<string, PhoneUseDevice>;
  bindings: Record<string, PhoneUseBinding>;
}

export type PhoneUseAppState = "closed" | "open" | "busy" | "missing" | "starting";
export type PhoneUseAppStatus = { label: string; state: PhoneUseAppState; mode: PhoneUseMode; virtual?: true; fallback?: "available" | "active" };
