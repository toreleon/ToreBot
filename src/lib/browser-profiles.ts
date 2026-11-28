import { t } from "./i18n";
import { randomUuid } from "./random-uuid";
import type { BrowserProfile } from "@/state/config-status";

interface BrowserProfileUser {
  name: string;
  browserProfile?: string | null;
  busy?: boolean;
}

/** Partition routing is read-only: never reflect it through a config PATCH. */
export function browserProfilesForPatch(profiles: BrowserProfile[]): Array<Omit<BrowserProfile, "partitionId">> {
  return profiles.map(({ id, name, browser }) => ({ id, name, ...(browser ? { browser } : {}) }));
}

/** Sends the list the person edited, so another window's changes cannot silently disappear. */
export function browserProfilesMutation(current: BrowserProfile[], next: BrowserProfile[]) {
  return {
    browserProfiles: browserProfilesForPatch(next),
    expectedBrowserProfiles: browserProfilesForPatch(current),
  };
}

export function newBrowserProfileId(): string {
  return `profile-${randomUuid().replaceAll("-", "")}`;
}

/** A live turn may still be acting on this partition: refuse deletion rather than race the wipe. */
export function browserProfileDeletionBlockReason(
  bots: BrowserProfileUser[],
  profileId: string,
): string | null {
  const running = bots.filter((bot) => bot.browserProfile === profileId && bot.busy);
  if (!running.length) return null;
  const names = running.map((bot) => bot.name).join(", ");
  return running.length === 1
    ? t("settings.profiles.busyOne", { names })
    : t("settings.profiles.busyMany", { names });
}
