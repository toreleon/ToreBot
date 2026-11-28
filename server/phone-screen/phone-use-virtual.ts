import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { ANDROID_EMULATOR_CLAIM } from "../../shared/android-emulator.ts";
import { CONTROL_WAIT_MS } from "../control-client.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createPhoneGate } from "../routes/phone-gate.ts";
import { createPhoneScreenRoutes } from "../routes/phone-screen.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import { appInstalled, appOnDisplay, displayAppPresence, latestAppCrash, openBoundApp } from "./app-window.ts";
import { createPhoneHold } from "./hold.ts";
import { connectPhoneGuest, type createPhoneDeviceIo } from "./phone-device-io.ts";
import { phoneUseKey, type PhoneDeviceTarget, type PhoneUseTarget } from "./phone-use-config.ts";
import { ensureScrcpyServer } from "./scrcpy-server-file.ts";
import { needsClipboard, textMessage } from "./scrcpy-wire.ts";
import { openPhoneSession } from "./session.ts";

const DEFAULT_VIRTUAL_DISPLAYS = 2;
const DISPLAY_IDLE_MS = 90_000;
const VACANT_DISPLAY_MS = 750;

type VirtualTarget = PhoneUseTarget & { app: NonNullable<PhoneUseTarget["app"]> };
type Resources = Pick<TurnResources, "holder" | "owns" | "releaseOne" | "startWaiting" | "stopWaiting">;

export function createVirtualPhoneUse(deps: {
  target: (botId: string) => PhoneUseTarget | null;
  enabled: () => boolean;
  io: (deviceId: string) => ReturnType<typeof createPhoneDeviceIo>;
  resources: Resources;
  claim(owner: TurnOwner, resource: string): boolean;
  upgrades: Upgrades;
  live(auth: RequestAuth): boolean;
  dataDir: string;
  serverFile?: () => Promise<string>;
  idleMs?: number;
}) {
  const entries = new Map<string, ReturnType<typeof createDisplay>>();
  const queue = new Map<string, Set<TurnOwner>>();
  const key = (botId: string) => phoneUseKey(deps.target(botId));
  const full = ({ deviceId, emulator }: PhoneDeviceTarget) =>
    [...entries.values()].filter((entry) => entry.target.deviceId === deviceId).length >= (emulator.maxVirtualDisplays ?? DEFAULT_VIRTUAL_DISPLAYS);
  const serverFile = deps.serverFile ?? (() => ensureScrcpyServer(deps.dataDir));

  function createDisplay(botId: string, target: VirtualTarget, install: boolean) {
    const controller = new AbortController();
    const assignment = phoneUseKey(target);
    let data: Awaited<ReturnType<typeof open>> | undefined;
    let watched = false;
    let timer: NodeJS.Timeout | undefined;
    let stopping: Promise<void> | undefined;
    let revision = 0;
    let vacantSince: number | undefined;
    const isCurrent = () => !controller.signal.aborted && assignment === key(botId);
    const usable = () => isCurrent() && Boolean(data);
    const manual = createPhoneHold({ onChange(held) { revision++; data?.gate.holdChanged(held); screen.holdChanged(held); } });
    const screen = createPhoneScreenRoutes({ ...deps, hold: {
      get held() { return manual.held; }, take: manual.take, release: manual.release,
      used() { manual.used(); used(); },
      watched(open) { watched = open; manual.watched(open); used(); },
    }, registerUpgrade: false, emulator: (id) => botId === id && usable() ? target.emulator : null,
    canViewEmulator: () => usable(), display: () => data?.screenId,
    async text(_botId, session, text, allowed) {
      if (!data || session !== data.session || !allowed()) return;
      if (!needsClipboard(text)) return session.send(textMessage(text));
      await deps.io(target.deviceId).paste(session, data.guest, text, async () => {
        if (!allowed()) throw new Error("The display's control changed.");
      }, controller.signal);
    } });
    manual.watched(false);

    function used() {
      clearTimeout(timer);
      if (watched || !usable()) return;
      timer = setTimeout(() => { if (!watched) void close(); }, deps.idleMs ?? DISPLAY_IDLE_MS);
      timer.unref();
    }

    async function open() {
      const guest = await connectPhoneGuest(target.emulator);
      if (!guest) throw new Error("The Android emulator is offline.");
      const shell = async (args: string[]) => (await guest.run(args)).toString("utf8");
      const installed = await appInstalled(shell, target.app);
      if (!installed && !install) throw new Error("Install the assigned app from Google Play first.");
      const file = await serverFile();
      let previousCrash: string | null | undefined;
      controller.signal.throwIfAborted();
      const session = await openPhoneSession({ adbPath: target.emulator.adbPath, adbArgs: guest.adbArgs,
        serverFile: file, virtual: { signal: controller.signal, async launch(displayId) {
          if (!isCurrent()) throw new Error("The Phone assignment changed.");
          if (installed) {
            previousCrash = await latestAppCrash(shell, target.app).catch(() => undefined);
            controller.signal.throwIfAborted();
            await openBoundApp(shell, target.app, displayId);
          }
          else await shell(["shell", "am", "start", "-W", "--display", String(displayId), "--user", String(target.app.androidUser),
            "-a", "android.intent.action.VIEW", "-d", `market://details?id=${target.app.packageName}`, "-p", "com.android.vending"]);
          const expected = installed ? target.app : { ...target.app, packageName: "com.android.vending" };
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            if (await appOnDisplay(shell, expected, displayId)) return;
            await delay(200, undefined, { signal: controller.signal });
          }
          throw new Error("The assigned app requires a different Android display.");
        } } }, target.emulator.serial);
      if (!isCurrent()) { await session.close(); throw new Error("The Phone assignment changed."); }
      const screenId = `${target.deviceId}:${session.displayId}:${randomUUID()}`;
      const resource = `computer:android-display:${screenId}`;
      const claim = (owner: TurnOwner) => {
        if (!usable()) return false;
        const current = deps.resources.holder(resource);
        if (!deps.claim(owner, resource)) return false;
        if (!current) gate.requireRead(owner);
        used();
        return true;
      };
      const gate = createPhoneGate({ enabled: deps.enabled, hold: manual, resources: deps.resources, claim,
        target: { path: ANDROID_EMULATOR_CLAIM, resource }, automaticHandoff: true,
        async waitForClaim(ctx) {
          const deadline = Date.now() + CONTROL_WAIT_MS;
          deps.resources.startWaiting(resource, ctx.turn);
          try {
            while (usable() && !ctx.signal.aborted && Date.now() < deadline) {
              ctx.requireActive();
              if (claim(ctx.turn)) return true;
              await delay(200, undefined, { signal: ctx.signal }).catch(() => {});
            }
            return false;
          } finally {
            deps.resources.stopWaiting(resource, ctx.turn);
          }
        },
      });
      const detach = screen.retain(screenId, session);
      void session.closed.then(() => close());
      return { guest, session, screenId, resource, gate, detach, previousCrash };
    }

    const ready = open().then((opened) => { data = opened; used(); return opened; });

    async function closeIfDismissed(reopening: boolean) {
      if (!data || !usable()) return false;
      const { guest, session, previousCrash } = data;
      const shell = async (args: string[]) => (await guest.run(args)).toString("utf8");
      const presence = await displayAppPresence(shell, target.app, session.displayId).catch(() => "unknown");
      const crash = presence === "covered" && previousCrash !== undefined
        ? await latestAppCrash(shell, target.app).catch(() => null) : null;
      if (!usable()) return false;
      if (crash && crash !== previousCrash) {
        await close();
        return true;
      }
      if (presence !== "vacant") {
        vacantSince = undefined;
        return false;
      }
      vacantSince ??= Date.now();
      if (!reopening && Date.now() - vacantSince < VACANT_DISPLAY_MS) return false;
      await close();
      return true;
    }

    function close() {
      return stopping ??= (async () => {
        controller.abort();
        clearTimeout(timer);
        try {
          const opened = await ready.catch(() => undefined);
          const holder = opened && deps.resources.holder(opened.resource);
          if (holder && opened) deps.resources.releaseOne(opened.resource, holder);
          manual.release();
          manual.stop();
          screen.closeViews();
          opened?.detach();
          await screen.closeAll();
        } finally {
          if (entries.get(botId)?.assignment === assignment) entries.delete(botId);
        }
      })();
    }

    void ready.catch(() => close());
    return { target, assignment, ready, isCurrent, usable, screen, close, closeIfDismissed, used, manual,
      get data() { return data; },
      get revision() { return revision; },
      inUse: () => Boolean(data && deps.resources.holder(data.resource)),
    };
  }

  function start(botId: string, target: VirtualTarget, waiting?: TurnOwner, install = false) {
    const entry = entries.get(botId);
    if (entry?.isCurrent()) return entry;
    if (entry || full(target)) return undefined;
    const first = queue.get(target.deviceId)?.values().next().value;
    if (first && first !== waiting) return undefined;
    const started = createDisplay(botId, target, install);
    entries.set(botId, started);
    return started;
  }

  return {
    get: (botId: string) => entries.get(botId),
    full,
    open: (botId: string, target: VirtualTarget) => start(botId, target, undefined, true),
    async wait(botId: string, target: VirtualTarget, ctx: { turn: TurnOwner; signal: AbortSignal; requireActive(): void }) {
      const current = start(botId, target);
      if (current) return current;
      const waiting = queue.get(target.deviceId) ?? new Set<TurnOwner>();
      queue.set(target.deviceId, waiting);
      waiting.add(ctx.turn);
      const deadline = Date.now() + CONTROL_WAIT_MS;
      const resource = `computer:android:${target.deviceId}:display`;
      deps.resources.startWaiting(resource, ctx.turn);
      try {
        while (!ctx.signal.aborted && Date.now() < deadline) {
          ctx.requireActive();
          const entry = start(botId, target, ctx.turn);
          if (entry) return entry;
          await delay(200, undefined, { signal: ctx.signal }).catch(() => {});
        }
        return undefined;
      } finally {
        waiting.delete(ctx.turn);
        deps.resources.stopWaiting(resource, ctx.turn);
        if (!waiting.size) queue.delete(target.deviceId);
      }
    },
    changed() { for (const entry of entries.values()) if (!entry.isCurrent()) void entry.close(); },
    closeForOwner(id: string) { for (const entry of entries.values()) entry.screen.closeForOwner(id); },
    close: () => Promise.all([...entries.values()].map((entry) => entry.close())),
  };
}
