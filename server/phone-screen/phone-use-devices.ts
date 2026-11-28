import { setTimeout as delay } from "node:timers/promises";

import { ANDROID_EMULATOR_CLAIM, ANDROID_EMULATOR_ROUTE, ANDROID_TINDER_PROFILE, type AndroidEmulatorScreen } from "../../shared/android-emulator.ts";
import type { PhoneUseAppState, PhoneUseBinding } from "../../shared/phone-use.ts";
import { CONTROL_WAIT_MS } from "../control-client.ts";
import { callPhoneTool, parseSteps, phoneClaimTool, runPhoneAdb, type EnsureClaim, type ToolResult } from "../drivers/phone-proxy.ts";
import { requireAssignedApp, type PhoneToolApp } from "../drivers/phone-use-app.ts";
import { isSameOrigin, type RequestAuth } from "../request-auth.ts";
import { createPhoneGate, type PhoneGateContext } from "../routes/phone-gate.ts";
import { createPhoneScreenRoutes } from "../routes/phone-screen.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import { appInForeground, appInstalled, openBoundApp } from "./app-window.ts";
import { emulatorAdbArgs, emulatorKey } from "./emulator.ts";
import { createPhoneHold } from "./hold.ts";
import { createOnDemandPhone, createPhoneDeviceIo, type AndroidGuest, type PhoneServiceAction } from "./phone-device-io.ts";
import { phoneToolRefusal, phoneToolRuntime } from "./phone-tool-runtime.ts";
import { phoneUseKey, type PhoneUseTarget } from "./phone-use-config.ts";
import { createVirtualPhoneUse } from "./phone-use-virtual.ts";
import { ensureScrcpyServer } from "./scrcpy-server-file.ts";
import { needsClipboard, textMessage } from "./scrcpy-wire.ts";

type Selection = { botId: string; key: string };
const DEVICE_IDLE_MS = 90_000;

export function createPhoneUseDevices(deps: {
  enabled: () => boolean;
  target: (botId: string) => PhoneUseTarget | null;
  hasVirtual?: (deviceId: string) => boolean;
  resources: Pick<TurnResources, "holder" | "owns" | "releaseOne" | "startWaiting" | "stopWaiting">;
  claim: (owner: TurnOwner, resource: string) => boolean;
  upgrades: Upgrades;
  live: (auth: RequestAuth) => boolean;
  dataDir: string;
  serverFile?: () => Promise<string>;
  service?: (action: PhoneServiceAction, unit: string) => Promise<boolean>;
  idleMs?: number;
}) {
  const devices = new Map<string, ReturnType<typeof createDevice>>();
  const backups = new Map<string, string>();
  const switching = new Set<string>();
  const operations = new Set<string>();
  const submitted = new Map<string, Set<string>>();
  const io = (deviceId: string) => devices.get(deviceId)!.io;
  const virtual = createVirtualPhoneUse({ ...deps, io, target: currentTarget });
  deps.upgrades.route((path) => deps.enabled() && ANDROID_EMULATOR_ROUTE.exec(path)?.[2] === "/stream");

  function currentTarget(botId: string): PhoneUseTarget | null {
    const target = deps.target(botId);
    return target?.fallback && backups.get(botId) === phoneUseKey(target)
      ? { ...target.fallback, app: { ...target.app!, display: undefined } } : target;
  }

  function createDevice(configured: PhoneUseTarget) {
    const id = configured.deviceId;
    const resource = `computer:android-emulator:${configured.emulator.port}:${configured.emulator.serial}`;
    let selection: Selection | undefined;
    let opening = false;
    let lastUse = 0;
    let watching = false;
    const io = createPhoneDeviceIo();
    const lifecycle = createOnDemandPhone(configured.emulator, () => !opening && !watching && !hold.held && !holder(), deps.service, deps.idleMs);
    const hold = createPhoneHold({ onChange(held) { gate.holdChanged(held); screen.holdChanged(held); } });
    hold.watched(false);
    const target = (botId: string) => {
      const current = currentTarget(botId);
      return current?.deviceId === id && emulatorKey(current.emulator) === emulatorKey(configured.emulator) ? current : null;
    };
    const selected = (botId: string) => selection?.botId === botId && phoneUseKey(target(botId)) === selection.key;
    const clear = () => {
      selection = undefined;
      screen.closeViews();
      hold.release();
    };
    const select = (botId: string, key: string) => {
      if (selection?.botId === botId && selection.key === key) return;
      clear();
      selection = { botId, key };
    };
    const holder = () => {
      const current = deps.resources.holder(resource);
      if (!current || Date.now() - lastUse < DEVICE_IDLE_MS) return current;
      deps.resources.releaseOne(resource, current);
      return undefined;
    };
    const busy = (botId: string) => opening || (!selected(botId) && (hold.held || Boolean(holder())));
    const claim = (owner: TurnOwner) => {
      const botId = (owner as TurnOwner & { botId: string }).botId;
      const key = phoneUseKey(target(botId));
      const current = holder();
      if (!key || opening || (hold.held && !selected(botId)) || !deps.claim(owner, resource)) return false;
      select(botId, key);
      if (!current) gate.requireRead(owner);
      lastUse = Date.now();
      lifecycle.used();
      return true;
    };
    const gate = createPhoneGate({ enabled: deps.enabled, hold, resources: deps.resources, claim,
      target: { path: ANDROID_EMULATOR_CLAIM, resource }, automaticHandoff: true,
      async waitForClaim(ctx) {
        const deadline = Date.now() + CONTROL_WAIT_MS;
        deps.resources.startWaiting(resource, ctx.turn);
        try {
          while (!ctx.signal.aborted && Date.now() < deadline) {
            ctx.requireActive();
            if (claim(ctx.turn)) return true;
            await delay(250, undefined, { signal: ctx.signal }).catch(() => {});
          }
          return false;
        } finally {
          deps.resources.stopWaiting(resource, ctx.turn);
        }
      },
    });
    const screen = createPhoneScreenRoutes({
      ...deps, hold: { get held() { return hold.held; }, take: hold.take, release: hold.release,
        used() { hold.used(); lifecycle.used(); }, watched(open) { watching = open; hold.watched(open); lifecycle.used(); } },
      registerUpgrade: false, emulator: (botId) => target(botId)?.emulator ?? null,
      canViewEmulator: (botId) => !opening && selected(botId),
      async text(_botId, session, text, allowed) {
        if (!needsClipboard(text)) { if (allowed()) session.send(textMessage(text)); return; }
        const guest = await lifecycle.connect();
        if (!guest) throw new Error("The Android emulator is offline.");
        await io.paste(session, guest, text, async () => { if (!allowed()) throw new Error("The display's control changed."); });
      },
    });

    return {
      matches: (value: PhoneUseTarget) => emulatorKey(configured.emulator) === emulatorKey(value.emulator),
      screen, gate, selected, select, busy, holder, io, lifecycle,
      changed() {
        if (selection && !selected(selection.botId)) clear();
      },
      async open(botId: string, key: string, run: (args: string[]) => Promise<string>, app: PhoneUseBinding, installed: boolean) {
        if (busy(botId) || holder()) return false;
        select(botId, key);
        opening = true;
        try {
          if (installed) await openBoundApp(run, app, deps.hasVirtual?.(id) ? 0 : undefined);
          else await run(["shell", "am", "start", "-W", "--user", String(app.androidUser), "-a", "android.intent.action.VIEW",
            "-d", `market://details?id=${app.packageName}`, "-p", "com.android.vending"]);
          if (!selected(botId)) return false;
          hold.take();
          return true;
        } finally {
          opening = false;
          lifecycle.used();
        }
      },
      async close() {
        clear();
        hold.stop();
        await Promise.all([screen.closeAll(), lifecycle.close()]);
      },
      personHolding: () => hold.held,
    };
  }

  function state(target: PhoneUseTarget) {
    const current = devices.get(target.deviceId);
    if (current?.matches(target)) return current;
    if (current) void current.close();
    const device = createDevice(target);
    devices.set(target.deviceId, device);
    return device;
  }

  const route: RouteHandler = async (ctx) => {
    const match = ANDROID_EMULATOR_ROUTE.exec(ctx.path);
    if (!match || !deps.enabled()) return PASS;
    const { auth, req, res, json, method } = ctx;
    const [, botId, suffix] = match;
    const assigned = deps.target(botId);
    if (!assigned) return json(res, 404, { error: "This bot has no assigned Phone." });
    const opening = suffix === "/open" || suffix === "/backup";
    if (method !== (opening ? "POST" : "GET")) return json(res, 405, { error: "method not allowed" });
    if (suffix && !isSameOrigin(req)) return json(res, 403, { error: "forbidden: cross-origin request" });
    if (opening && (!deps.live(auth) || (auth.kind === "session" && !auth.scopes.includes("admin")))) {
      return json(res, 403, { error: "Only the workspace owner can open an app on this Phone." });
    }
    if (suffix === "/backup" && !assigned.fallback) return json(res, 404, { error: "This app has no backup Phone." });
    if (switching.has(botId) && suffix) return json(res, 409, { error: "This app is changing phones." });
    if (opening && assigned.fallback) {
      const useBackup = suffix === "/backup";
      const wasBackup = backups.get(botId) === phoneUseKey(assigned);
      if (useBackup !== wasBackup) {
        if (virtual.get(botId)?.inUse() || (wasBackup && state(currentTarget(botId)!).holder())) {
          return json(res, 409, { error: "The bot is using this app. Wait for it to finish before changing phones." });
        }
        if (useBackup) backups.set(botId, phoneUseKey(assigned)!);
        else backups.delete(botId);
        const before = wasBackup ? devices.get(assigned.fallback.deviceId) : undefined;
        before?.changed();
        const closing = virtual.get(botId)?.close();
        if (closing) {
          switching.add(botId);
          try { await closing; } finally { switching.delete(botId); }
        }
      }
    }
    const target = currentTarget(botId);
    if (!target || phoneUseKey(deps.target(botId)) !== phoneUseKey(assigned)) return json(res, 404, { error: "This Phone assignment changed." });
    const device = state(target);
    const key = phoneUseKey(target)!;
    if (!target.app) {
      if (device.busy(botId)) return json(res, 409, { error: "Another bot is using this Phone." });
      device.select(botId, key);
      return device.screen.route(ctx);
    }
    res.setHeader("cache-control", "no-store");
    const { app, emulator } = target;
    const isVirtual = app.display === "virtual";
    const report = (ready: boolean, appState: PhoneUseAppState) => ({
      name: emulator.name, ready, app: { label: app.label, mode: app.mode, state: appState,
        ...(isVirtual ? { virtual: true } : {}), ...(assigned.fallback ? { fallback: isVirtual ? "available" : "active" } : {}) },
    } satisfies AndroidEmulatorScreen);
    const unchanged = () => phoneUseKey(currentTarget(botId)) === key;
    if (isVirtual) {
      let entry = virtual.get(botId);
      if (suffix === "/stream") return entry?.usable() ? entry.screen.route(ctx) : json(res, 409, { error: "Open the assigned app in Phone first." });
      if (await entry?.closeIfDismissed(opening)) entry = undefined;
      if (!unchanged()) return json(res, 404, { error: "This Phone assignment changed." });
      if (opening) {
        entry = virtual.open(botId, { ...target, app });
        if (!entry) return json(res, 409, { error: "All virtual displays are in use." });
        try { await entry.ready; } catch (error) { return json(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
        if (!entry.usable() || !deps.live(auth)) return json(res, 409, { error: "This Phone assignment changed." });
        if (!entry.inUse()) entry.manual.take();
        entry.used();
        return json(res, 200, report(true, "open"));
      }
      if (entry?.usable()) return json(res, 200, report(true, "open"));
      if (entry?.isCurrent()) return json(res, 200, report(true, "starting"));
      if (virtual.full(target)) return json(res, 200, report(true, "busy"));
      const guest = await device.lifecycle.connect();
      const installed = guest && await appInstalled(shellFor(guest), app).catch(() => false);
      return json(res, 200, report(Boolean(guest), guest && !installed ? "missing" : "closed"));
    }
    if (device.busy(botId)) return suffix ? json(res, 409, { error: "Another bot is using this Phone." }) : json(res, 200, report(true, "busy"));
    if (!opening && device.lifecycle.starting) return json(res, 200, report(false, "starting"));
    const guest = await (opening ? device.lifecycle.open() : device.lifecycle.connect());
    if (!unchanged()) return json(res, 404, { error: "This Phone assignment changed." });
    if (!guest) return suffix ? json(res, 409, { error: "The Android emulator is offline." }) : json(res, 200, report(false, "closed"));
    const run = shellFor(guest);
    const open = device.selected(botId) && device.personHolding() || await appInForeground(run, app, deps.hasVirtual?.(target.deviceId) ? 0 : undefined).catch(() => false);
    const installed = open || await appInstalled(run, app).catch(() => false);
    if (!unchanged()) return json(res, 404, { error: "This Phone assignment changed." });
    if (device.busy(botId)) return suffix ? json(res, 409, { error: "Another bot is using this Phone." }) : json(res, 200, report(true, "busy"));
    if (opening) {
      if (!await device.open(botId, key, run, app, installed)) return json(res, 409, { error: "The Phone is in use." });
      return json(res, 200, report(true, "open"));
    }
    if (suffix === "/stream") {
      if (!open) return json(res, 409, { error: "Open the assigned app in Phone first." });
      device.select(botId, key);
      return device.screen.route(ctx);
    }
    return json(res, 200, report(true, open ? "open" : installed ? "closed" : "missing"));
  };

  const shellFor = (guest: AndroidGuest) => (args: string[]) => guest.run(args).then((result) => result.toString("utf8"));

  async function tool(ctx: PhoneGateContext & { turn: TurnOwner & { botId: string } }, request: { name: string; args: Record<string, unknown> },
      options: { review: boolean; env: NodeJS.ProcessEnv; profileWorkspace?: string }): Promise<ToolResult> {
    const { botId, generation, threadId } = ctx.turn;
    const target = currentTarget(botId);
    if (!target?.app) return refused("This bot has no assigned Phone app.");
    const { app, emulator } = target;
    const { name, args } = request;
    const problem = phoneToolRefusal(name, args, app, options.review);
    if (problem) return refused(problem);
    const device = state(target);
    const scopedApp: PhoneToolApp = { ...app, deviceId: target.deviceId, botId, generation };
    if (name === "status") return callPhoneTool(name, args, async () => ({ ok: true }),
      (command, config) => runPhoneAdb([...emulatorAdbArgs(emulator), ...command], config, emulator.adbPath), emulator);
    const call = JSON.stringify([threadId, generation]);
    if (operations.has(call)) return refused("A Phone tool call is already in progress.");
    operations.add(call);
    try {
      const steps = name === "batch" ? parseSteps(args.steps) : undefined;
      const first = phoneClaimTool(name, args);
      if (first === "open_app") requireAssignedApp(scopedApp, steps ? steps[0].name : args.name);
      const isVirtual = app.display === "virtual";
      const assignment = phoneUseKey(target);
      const verify = () => {
        ctx.requireActive();
        ctx.signal.throwIfAborted();
        if (assignment !== phoneUseKey(currentTarget(botId))) throw new Error("The app changed phones. Read Phone again.");
      };
      let entry = isVirtual ? virtual.get(botId) : undefined;
      if (isVirtual && !entry?.isCurrent()) {
        if (first !== "open_app") return refused(`Open ${app.label} first, then read its screen.`);
        entry = await virtual.wait(botId, { ...target, app }, { ...ctx, requireActive: verify });
        if (!entry) return refused("All virtual displays are in use. Let an app finish and try again.");
      }
      const view = await entry?.ready;
      const reserve = view?.gate.reserve ?? device.gate.reserve;
      const displayId = view?.session.displayId ?? (deps.hasVirtual?.(target.deviceId) ? 0 : undefined);
      const guest = view?.guest ?? await device.lifecycle.open();
      if (!guest) return refused("The Android emulator is offline.");
      let revision: number | undefined;
      const ensure: EnsureClaim = async (midCall, toolName) => {
        verify();
        if (entry && (!entry.usable() || (midCall && revision !== entry.revision))) return { ok: false, message: "Control changed. Read the app's screen before continuing." };
        const decision = await reserve({ ...ctx, requireActive: verify }, midCall ? { wait: false } : { tool: toolName });
        if (!decision.ok) return { ok: false, message: decision.error ?? "Control changed. Read the app's screen before continuing." };
        if (!midCall) revision = entry?.revision;
        entry?.used();
        return { ok: true };
      };
      const runtime = phoneToolRuntime({ emulator, guest, app: scopedApp, io: device.io, signal: ctx.signal,
        serverFile: deps.serverFile ?? (() => ensureScrcpyServer(deps.dataDir)), session: view?.session, displayId,
        photoPicker: app.packageName === "com.tinder" && name === ANDROID_TINDER_PROFILE && args.action === "add_photo",
        async check() { const read = await ensure(true); if (!read.ok) throw new Error(read.message); },
      });
      const photos = name === ANDROID_TINDER_PROFILE ? submitted.get(call) ?? new Set<string>() : undefined;
      if (photos && !submitted.has(call)) {
        if (submitted.size === 128) submitted.delete(submitted.keys().next().value!);
        submitted.set(call, photos);
      }
      return await callPhoneTool(name, args, ensure, guest.adb, emulator, options.profileWorkspace, scopedApp,
        { dataDir: deps.dataDir, ...runtime, env: options.env, submittedPhotos: photos });
    } catch (error) {
      return refused(error instanceof Error ? error.message : String(error));
    } finally {
      operations.delete(call);
    }
  }

  return {
    route,
    tool,
    claim: (ctx: PhoneGateContext, target: PhoneUseTarget) => state(target).gate.internal(ctx),
    changed() {
      for (const [botId, key] of backups) if (phoneUseKey(deps.target(botId)) !== key) backups.delete(botId);
      for (const device of devices.values()) device.changed();
      virtual.changed();
    },
    closeForOwner(id: string) {
      for (const device of devices.values()) device.screen.closeForOwner(id);
      virtual.closeForOwner(id);
    },
    close: () => Promise.all([virtual.close(), ...[...devices.values()].map((device) => device.close())]),
  };
}

const refused = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text }] });
