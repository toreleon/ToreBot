import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { ANDROID_EMULATOR_CLAIM, ANDROID_EMULATOR_TOOL, androidEmulatorPath, type AndroidEmulatorScreen } from "../../shared/android-emulator.ts";
import type { PhoneUseConfig } from "../../shared/phone-use.ts";
import type { AppConfig } from "../config.ts";
import { callPhoneTool, type EnsureClaim, type ToolResult } from "../drivers/phone-proxy.ts";
import { json, readBody } from "../harness/http.ts";
import { createAndroidScreens } from "../host/android-screens.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createUpgrades } from "../routes/upgrades.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { fakePhone } from "../testing/fake-phone.ts";
import { TurnResources } from "../turn-resources.ts";
import { createAndroidMessageWatcher, readAndroidNotifications, type AndroidMessageTarget } from "./android-notifications.ts";
import { readPhoneUse } from "./phone-use-config.ts";

async function setup(virtual = false, maxVirtualDisplays?: number) {
  const home = mkdtempSync(join(tmpdir(), "omb-phone-use-"));
  const shared = fakePhone({ under: home, devices: "emulator-5584\tdevice model:Test transport_id:7" });
  const separate = fakePhone({ under: home, devices: "emulator-5586\tdevice model:Test transport_id:8" });
  for (const phone of [shared, separate]) {
    writeFileSync(join(phone.dir, "avd-properties"), "Test_Play\n1\n");
    writeFileSync(join(phone.dir, "apps"), "com.example.first\ncom.example.second\ncom.twitter.android\ncom.tinder\ncom.android.chrome\n");
    writeFileSync(join(phone.dir, "active-app"), "com.example.first");
  }
  const phoneUse: PhoneUseConfig = {
    devices: {
      shared: { name: "Test_Play", serial: "emulator-5584", adbPath: shared.adbPath, port: 15037 },
      separate: { name: "Test_Play", serial: "emulator-5586", adbPath: separate.adbPath, port: 15038 },
    },
    bindings: {
      first: { deviceId: "shared", label: "First", packageName: "com.example.first", androidUser: 0, mode: "agent" },
      second: { deviceId: "shared", label: "Second", packageName: "com.example.second", androidUser: 0, mode: "interactive" },
      x: { deviceId: "shared", label: "X", packageName: "com.twitter.android", androidUser: 0, mode: "person" },
      other: { deviceId: "separate", label: "Other", packageName: "com.example.first", androidUser: 0, mode: "agent" },
    },
  };
  const serviceCalls: string[] = [];
  if (virtual) {
    phoneUse.devices.shared.maxVirtualDisplays = maxVirtualDisplays;
    phoneUse.bindings.first = { ...phoneUse.bindings.first, display: "virtual", fallbackDeviceId: "separate" };
    phoneUse.bindings.second.display = "virtual";
    phoneUse.bindings.x.display = "virtual";
    phoneUse.bindings.tinder = { deviceId: "shared", label: "Tinder", packageName: "com.tinder", androidUser: 0, mode: "agent" };
    delete phoneUse.bindings.other;
    phoneUse.devices.separate.serviceUnit = "fixture-phone.service";
    separate.become("gone");
  }
  const cfg: AppConfig = { phoneUse };
  const resources = new TurnResources();
  const upgrades = createUpgrades();
  const turns = new Map<string, Parameters<ReturnType<typeof createAndroidScreens>["internal"]>[0]["turn"]>();
  const host = createAndroidScreens({
    local: true, config: () => cfg,
    bot: (id) => Object.hasOwn(phoneUse.bindings, id) ? {} : null, allowed: (specs) => specs,
    resources, claim: (owner, resource) => resources.claim(resource, owner),
    mint(owner) { turns.set(owner.botId, owner); return owner.botId; },
    live: () => true, upgrades, dataDir: home, port: 8799, routines: () => null, serverFile: async () => shared.serverFile,
    ...(virtual ? { idleMs: maxVirtualDisplays === undefined ? 2_500 : 90_000, async service(action: string, unit: string) {
      serviceCalls.push(`${action} ${unit}`);
      if (action === "start") separate.become("");
      if (action === "stop") separate.become("gone");
      return action !== "is-active";
    } } : {}),
  });
  for (const bot of Object.keys(phoneUse.bindings)) host.attachEmulator({}, bot, bot, "test-1");
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if ([ANDROID_EMULATOR_CLAIM, ANDROID_EMULATOR_TOOL].includes(url.pathname)) {
        const turn = turns.get(String(req.headers.authorization ?? ""));
        if (!turn) return json(res, 403, {});
        await host.internal({ method, path: url.pathname, res, json, turn, requireActive() {},
          signal: new AbortController().signal, readBody: () => readBody(req),
          imagesOnMessage: () => [], imagesForTurn: () => [], personTurn: req.headers["x-person-turn"] === "yes" });
      } else if (!await dispatchRoutes(host.routes, { req, res, url, path: url.pathname, method, json, readBody, auth: { kind: "loopback", scopes: ["admin", "client"] } })) {
        json(res, 404, {});
      }
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  };
  const server = createServer((req, res) => void handle(req, res));
  upgrades.attach(server, handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (bot: string, open = false) => fetch(origin + androidEmulatorPath(bot) + (open ? "/open" : ""),
    { method: open ? "POST" : "GET", headers: { origin } });
  return {
    phoneUse, cfg, host, shared, separate, request, turns, serviceCalls,
    backup: (bot: string) => fetch(origin + androidEmulatorPath(bot) + "/backup", { method: "POST", headers: { origin } }),
    stream: (bot: string) => new WebSocket(origin.replace("http:", "ws:") + androidEmulatorPath(bot) + "/stream", { origin }),
    claim: (bot: string, body: { tool: string } | { wait: false }, person = true) => fetch(origin + ANDROID_EMULATOR_CLAIM, {
      method: "POST", headers: { authorization: bot, "x-person-turn": person ? "yes" : "no", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    tool: async (bot: string, name: string, args: Record<string, unknown> = {}): Promise<{ result: ToolResult }> => (
      await fetch(origin + ANDROID_EMULATOR_TOOL, {
        method: "POST", headers: { authorization: bot, "x-person-turn": "yes", "content-type": "application/json" }, body: JSON.stringify({ name, args }),
      })
    ).json() as Promise<{ result: ToolResult }>,
    endTurn(bot: string) { resources.release(turns.get(bot)!); },
    async close() {
      await host.closeAll();
      upgrades.close();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await removeTempDir(home);
    },
  };
}

it("runs two apps on the same Android, scopes screenshots and input, and releases unwatched displays", async () => {
  const fixture = await setup(true);
  const streams: WebSocket[] = [];
  try {
    expect((await fixture.claim("first", { tool: "open_app" })).status).toBe(403);
    expect(await fixture.tool("first", "open_app", { name: "Second" })).toMatchObject({ result: { isError: true } });
    const opened = await Promise.all([
      fixture.tool("first", "open_app", { name: "First" }),
      fixture.tool("second", "open_app", { name: "Second" }),
    ]);
    expect(opened.map((entry) => entry.result.content[0])).toEqual([
      { type: "text", text: "Opened First." }, { type: "text", text: "Opened Second." },
    ]);
    expect(await (await fixture.request("x")).json()).toMatchObject({ app: { state: "busy", virtual: true } });
    const identifiers = ["first", "second"].map((bot) => {
      const launch = fixture.shared.calls().findLast((args) => args.includes(`com.example.${bot}/.Main`))!;
      return launch[launch.indexOf("--display") + 1];
    });
    expect(identifiers[0]).not.toEqual(identifiers[1]);

    const shots = await Promise.all([fixture.tool("first", "screenshot"), fixture.tool("second", "screenshot")]);
    expect(shots.map(({ result }) => {
      const image = result.content.find((part) => part.type === "image");
      return image && Buffer.from(image.data, "base64").subarray(8).toString();
    })).toEqual(identifiers);
    for (const bot of ["first", "second"]) {
      const ws = fixture.stream(bot);
      streams.push(ws);
      await once(ws, "open");
      await handoff(ws, true);
    }
    for (const [i, ws] of streams.entries()) ws.send(JSON.stringify({ type: "text", text: `Chữ ${i}` }));
    await expect.poll(() => identifiers.map((id) => {
      try { return readFileSync(join(fixture.shared.dir, `pasted-${id}`), "utf8"); } catch { return ""; }
    })).toEqual(["Chữ 0", "Chữ 1"]);
    await handoff(streams[0], false);
    expect((await fixture.tool("first", "screenshot")).result.isError).toBeUndefined();
    expect(await fixture.tool("second", "tap", { x: 20, y: 40 })).toMatchObject({ result: { isError: true } });

    fixture.endTurn("first");
    fixture.endTurn("second");
    for (const ws of streams) ws.terminate();
    await expect.poll(async () => {
      const screen: AndroidEmulatorScreen = await (await fixture.request("x")).json() as AndroidEmulatorScreen;
      return screen.app?.state;
    }, { timeout: 8_000 }).toBe("closed");
    expect((await fixture.request("x", true)).status).toBe(200);
  } finally {
    for (const ws of streams) ws.terminate();
    await fixture.close();
  }
});

it("runs Tinder on the main display alongside three virtual displays", async () => {
  const fixture = await setup(true, 3);
  try {
    expect(readPhoneUse(fixture.phoneUse)?.devices.shared.maxVirtualDisplays).toBe(3);
    const results = await Promise.all([
      fixture.tool("first", "open_app", { name: "First" }),
      fixture.tool("second", "open_app", { name: "Second" }),
      fixture.tool("tinder", "open_app", { name: "Tinder" }),
    ]);
    expect(results.map(({ result }) => result.isError)).toEqual([undefined, undefined, undefined]);
    expect((await fixture.request("x", true)).status).toBe(200);
    expect(await (await fixture.request("x")).json()).toMatchObject({ app: { state: "open", virtual: true, mode: "person" } });
    expect((await fixture.tool("tinder", "tap", { x: 20, y: 40 })).result.isError).toBeUndefined();
    expect(fixture.shared.calls().findLast((args) => args.includes("tap"))?.slice(-6)).toEqual(["input", "-d", "0", "tap", "20", "40"]);
    const packages = ["com.example.first", "com.example.second", "com.twitter.android", "com.tinder"];
    const screens = packages.map((name) => {
      const launch = fixture.shared.calls().findLast((args) => args.includes(`${name}/.Main`))!;
      return launch[launch.indexOf("--display") + 1];
    });
    expect(new Set(screens).size).toBe(4);
    expect(screens[3]).toBe("0");
  } finally {
    await fixture.close();
  }
});

it("closes an empty virtual screen and lets the person reopen the same app", async () => {
  const fixture = await setup(true, 3);
  const display = () => {
    const launch = fixture.shared.calls().findLast((args) => args.includes("com.twitter.android/.Main"))!;
    return launch[launch.indexOf("--display") + 1];
  };
  try {
    expect((await fixture.request("x", true)).status).toBe(200);
    const first = display();
    writeFileSync(join(fixture.shared.dir, `display-${first}`), "");
    expect(await (await fixture.request("x")).json()).toMatchObject({ app: { state: "open" } });
    await expect.poll(async () => {
      const screen = await (await fixture.request("x")).json() as AndroidEmulatorScreen;
      return screen.app?.state;
    }).toBe("closed");
    expect((await fixture.request("x", true)).status).toBe(200);
    expect(display()).not.toBe(first);
    expect(await (await fixture.request("x")).json()).toMatchObject({ app: { state: "open", virtual: true } });
  } finally {
    await fixture.close();
  }
});

it("closes a virtual screen when the assigned app crashes under an Android permission dialog", async () => {
  const fixture = await setup(true, 3);
  const exits = join(fixture.shared.dir, "exit-info");
  const crash = (index: number, pid: number, user: number) =>
    `ApplicationExitInfo #${index}:\n  timestamp=2026-11-27 09:00:00.000 pid=${pid} realUid=10221 packageUid=10221 definingUid=10221 user=${user}\n` +
    "  process=com.twitter.android reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0\n";
  try {
    writeFileSync(exits, crash(0, 141, 0));
    expect((await fixture.request("x", true)).status).toBe(200);
    const launch = fixture.shared.calls().findLast((args) => args.includes("com.twitter.android/.Main"))!;
    const display = launch[launch.indexOf("--display") + 1];
    writeFileSync(join(fixture.shared.dir, `display-${display}`), "com.google.android.permissioncontroller");
    writeFileSync(exits, crash(0, 142, 10) + crash(1, 141, 0));
    expect(await (await fixture.request("x")).json()).toMatchObject({ app: { state: "open" } });
    writeFileSync(exits, crash(0, 143, 0) + crash(1, 141, 0));
    expect(await (await fixture.request("x")).json()).toMatchObject({ ready: true, app: { state: "closed" } });
    expect((await fixture.request("x", true)).status).toBe(200);
  } finally {
    await fixture.close();
  }
});

it("opens a manually assigned HTTPS page in its Android browser", async () => {
  const fixture = await setup(true, 3);
  try {
    const app = fixture.phoneUse.bindings.x;
    app.packageName = "com.android.chrome";
    app.launchUrl = "https://x.com/?lang=en&source=phone";
    expect(readPhoneUse(fixture.phoneUse)?.bindings.x.launchUrl).toBe(app.launchUrl);
    expect((await fixture.request("x", true)).status).toBe(200);
    expect(fixture.shared.calls().findLast((args) => args.includes("start"))).toEqual(expect.arrayContaining([
      "--display", "-a", "android.intent.action.VIEW", "-d", `'${app.launchUrl}'`, "-p", "com.android.chrome",
    ]));
    app.mode = "agent";
    expect(readPhoneUse(fixture.phoneUse)).toBeNull();
    app.mode = "person";
    app.launchUrl = "https://account:password@x.com/";
    expect(readPhoneUse(fixture.phoneUse)).toBeNull();
  } finally {
    await fixture.close();
  }
});

it("starts the configured backup only on demand and restores the app's virtual display", async () => {
  const fixture = await setup(true);
  try {
    expect(await (await fixture.request("first")).json()).toMatchObject({ app: { fallback: "available", state: "closed" } });
    expect(fixture.serviceCalls).toEqual([]);
    expect(await (await fixture.backup("first")).json()).toMatchObject({ ready: true, app: { state: "open", fallback: "active" } });
    expect(fixture.serviceCalls).toEqual(["is-active fixture-phone.service", "start fixture-phone.service"]);
    expect((await fixture.tool("first", "open_app", { name: "First" })).result.isError).toBeUndefined();
    expect((await fixture.request("first", true)).status).toBe(409);
    fixture.endTurn("first");
    expect(await (await fixture.request("first", true)).json()).toMatchObject({ app: { state: "open", virtual: true, fallback: "available" } });
    await expect.poll(() => fixture.serviceCalls.at(-1), { timeout: 8_000 }).toBe("stop fixture-phone.service");
  } finally {
    await fixture.close();
  }
});

async function handoff(ws: WebSocket, held: boolean) {
  const timer = AbortSignal.timeout(3_000);
  const promise = new Promise<void>((resolve, reject) => {
    const receive = (data: Buffer, binary: boolean) => {
      if (binary || JSON.parse(data.toString()).held !== held) return;
      ws.off("message", receive);
      resolve();
    };
    timer.addEventListener("abort", () => { ws.off("message", receive); reject(timer.reason); }, { once: true });
    ws.on("message", receive);
  });
  ws.send(JSON.stringify({ type: held ? "take" : "handBack" }));
  await promise;
}

it("maps bots to packages, admits one controller per device, and queues a competing turn", async () => {
  const fixture = await setup();
  try {
    expect(fixture.host.appSetups()).toMatchObject({ first: { app: "First" }, second: { app: "Second" }, x: { app: "X" } });
    expect(await (await fixture.request("second")).json()).toMatchObject({ ready: true, app: { state: "closed" } });
    expect((await fixture.claim("x", { tool: "open_app" })).status).toBe(403);
    expect((await fixture.claim("second", { tool: "read_screen" }, false)).status).toBe(403);
    expect((await fixture.claim("first", { tool: "tap" })).status).toBe(423);
    expect((await fixture.claim("first", { tool: "read_screen" })).status).toBe(200);
    expect(await (await fixture.request("second")).json()).toMatchObject({ app: { state: "busy" } });
    const waiting = fixture.claim("second", { tool: "open_app" });
    let resolved = false;
    void waiting.then(() => { resolved = true; });
    await delay(100);
    expect(resolved).toBe(false);
    expect((await fixture.claim("other", { tool: "read_screen" })).status).toBe(200);
    fixture.endTurn("first");
    expect((await waiting).status).toBe(200);
    expect((await fixture.claim("first", { wait: false })).status).toBe(423);
    fixture.endTurn("second");
    expect((await fixture.request("x", true)).status).toBe(200);
    expect(fixture.shared.calls().findLast((args) => args.includes("start"))).toContain("com.twitter.android/.Main");
    expect(await (await fixture.request("x")).json()).toMatchObject({ ready: true, app: { state: "open", mode: "person" } });
    expect(readPhoneUse({ ...fixture.phoneUse, devices: { ...fixture.phoneUse.devices, duplicate: fixture.phoneUse.devices.shared } })).toBeNull();
  } finally {
    await fixture.close();
  }
});

it("fences running commands when the person takes control and when the binding changes", async () => {
  const fixture = await setup();
  let stream: WebSocket | undefined;
  try {
    expect((await fixture.claim("first", { tool: "read_screen" })).status).toBe(200);
    stream = fixture.stream("first");
    await once(stream, "open");
    const control = once(stream, "message");
    stream.send(JSON.stringify({ type: "take" }));
    await control;
    await expect.poll(async () => (await fixture.claim("first", { wait: false })).status).toBe(423);
    expect((await fixture.claim("first", { tool: "read_screen" })).status).toBe(200);
    fixture.phoneUse.bindings.first.packageName = "com.example.replaced";
    fixture.host.configSaved(fixture.cfg);
    expect((await fixture.claim("first", { wait: false })).status).toBe(403);
  } finally {
    stream?.terminate();
    await fixture.close();
  }
});

it("polls the device once and routes deduplicated notifications by package and Android user", async () => {
  const fixture = await setup();
  const targets: AndroidMessageTarget[] = ["first", "second"].map((botId) => {
    const { packageName, androidUser } = fixture.phoneUse.bindings[botId];
    return { hookId: botId, botId, emulator: fixture.phoneUse.devices.shared, source: { packageName, androidUser, channels: ["inbox"] } };
  });
  const deliveries: string[] = [];
  const watcher = createAndroidMessageWatcher({ targets: () => targets, enqueue: (target) => deliveries.push(target.botId), cancelQueued() {} });
  const records = join(fixture.shared.dir, "notifications.json");
  try {
    writeFileSync(records, "{}");
    await watcher.poll();
    const entries = [["0", "com.example.first"], ["0", "com.example.second"], ["10", "com.example.second"], ["0", "com.example.unrelated"]];
    writeFileSync(records, JSON.stringify(Object.fromEntries(entries.map(([user, name]) => {
      const key = `${user}|${name}|1|message|12345`;
      return [key, `NotificationRecord(0x123: pkg=${name} user=UserHandle{${user}} key=${key}: Notification(channel=inbox priority=0))\n  mUpdateTimeMs=1000\n`];
    }))));
    const before = fixture.shared.calls().length;
    expect([...await readAndroidNotifications(targets)].map(([key, events]) => [key, events.length])).toEqual([["first", 1], ["second", 1]]);
    const commands = fixture.shared.calls().slice(before);
    expect(commands.filter((argv) => argv.slice(-3).join(" ") === "cmd notification list")).toHaveLength(1);
    expect(commands.filter((argv) => argv.includes("get"))).toHaveLength(2);
    await watcher.poll();
    await watcher.poll();
    expect(deliveries).toEqual(["first", "second"]);
  } finally {
    await watcher.stop();
    await fixture.close();
  }
});

it("scopes the managed proxy's launch, observations and input to the assigned package", async () => {
  const app = { packageName: "com.example.first", androidUser: 0, deviceId: "phone", botId: "bot", generation: "turn", label: "First" };
  const emulator = { name: "Test_Play", serial: "emulator-5584", port: 15037, adbPath: "/fixture/adb" };
  const claim: EnsureClaim = async () => ({ ok: true });
  let foreground = "com.example.first";
  const adb = vi.fn(async (command: string[]) => {
    if (command[0] === "devices") return Buffer.from("emulator-5584 device transport_id:7");
    if (command[3]?.startsWith("getprop")) return Buffer.from("Test_Play\n1\n");
    if (command[3] === "dumpsys") return Buffer.from(`topResumedActivity=ActivityRecord{123 u0 ${foreground}/.Main t1}\n`);
    if (command[3] === "uiautomator") return Buffer.from(
      '<?xml version="1.0"?><hierarchy><node text="First inbox" package="com.example.first" bounds="[0,0][120,240]"/>' +
      '<node text="Second app" package="com.example.second" bounds="[0,0][120,240]"/></hierarchy>',
    );
    return Buffer.from("");
  });
  const call = (name: string, args: Record<string, unknown>) => callPhoneTool(name, args, claim, adb, emulator, undefined, app);
  expect((await call("open_app", { name: "com.example.second" })).isError).toBe(true);
  expect((await call("tinder_chat", { action: "list" })).isError).toBe(true);
  const screen = JSON.stringify((await call("read_screen", {})).content);
  expect(screen).toContain("First inbox");
  expect(screen).not.toContain("Second app");
  foreground = "com.example.second";
  expect((await call("tap", { x: 110, y: 100 })).isError).toBe(true);
  expect(adb.mock.calls.map(([args]) => args).some((args) => args.includes("input") || args.includes("start"))).toBe(false);
});
