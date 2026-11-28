import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { ANDROID_EMULATOR_MCP, androidEmulatorPath, type AndroidEmulatorScreen, type AndroidEmulatorSetup } from "../../shared/android-emulator";
import { canUseMcpServer, type ToolScope } from "../../shared/tool-scope";
import { usbPhoneTakeoverEnabled, type FeatureFlagConfig } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { usePageVisible } from "@/lib/page-visible";
import { api } from "@/state/api";
import type { ConfigStatus } from "@/state/config-status";
import { PhoneScreenPanel } from "./PhoneScreenPanel";
import { AndroidDevicePanel, useAndroidUsbDevices, type AndroidUsbDevicesStatus } from "./AndroidDevicePanel";
import { Select } from "./Select";

export function useAndroidPanel(config: (FeatureFlagConfig & Pick<ConfigStatus, "phoneUse" | "androidEmulator">) | null | undefined,
  bot: { id: string; mcpServers?: string[] | null; toolScope?: ToolScope }) {
  const serverPhones = usbPhoneTakeoverEnabled(config);
  const usb = useAndroidUsbDevices(serverPhones);
  const setup: AndroidEmulatorSetup | undefined = config?.phoneUse?.[bot.id] ?? config?.androidEmulator;
  const name = setup && (!setup.botId || setup.botId === bot.id) &&
    (!bot.mcpServers || bot.mcpServers.includes(ANDROID_EMULATOR_MCP)) && canUseMcpServer(bot.toolScope, ANDROID_EMULATOR_MCP)
    ? setup.name : undefined;
  return { name, usb, serverPhones, connected: Boolean(name) || usb.devices.length > 0 };
}

function EmulatorScreen({ botId, name }: { botId: string; name: string }) {
  const path = androidEmulatorPath(botId);
  const pageVisible = usePageVisible();
  const [screen, setScreen] = useState<AndroidEmulatorScreen>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const action = useRef({ pending: false, version: 0 });

  useEffect(() => {
    if (!pageVisible) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const version = action.current.version;
      const relevant = () => !abort.signal.aborted && action.current.version === version;
      try {
        if (action.current.pending) return;
        const screen = await api<AndroidEmulatorScreen>(path, { background: true, signal: abort.signal, timeoutMs: 5_000 });
        if (relevant()) setScreen(screen);
      } catch {
        if (relevant()) setScreen({ name, ready: false });
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(refresh, 2_000);
      }
    };
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [path, name, pageVisible]);

  const app = screen?.app;
  async function openApp(location: "open" | "backup") {
    if (action.current.pending) return;
    action.current = { pending: true, version: action.current.version + 1 };
    setOpening(true);
    setError(undefined);
    try {
      setScreen(await api<AndroidEmulatorScreen>(`${path}/${location}`, { method: "POST", timeoutMs: 85_000 }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      action.current.pending = false;
      setOpening(false);
    }
  }

  const alternative = app?.fallback === "active" ? "open" : "backup";
  const otherDisplay = app?.fallback && (
    <button type="button" disabled={opening} onClick={() => void openApp(alternative)} className="ui-button ui-button-sm self-center">
      {t(alternative === "open" ? "computer.android.returnToVirtual" : "computer.android.openOnBackup")}
    </button>
  );

  if (!opening && screen?.ready && (!app || app.state === "open")) {
    return (
      <>
        <PhoneScreenPanel serial={screen.name} name={app?.label ?? screen.name} path={`${path}/stream`} virtual={app?.virtual} fitPanel />
        {otherDisplay}
        {error && <div role="alert" className="text-center text-[13px] text-danger">{error}</div>}
      </>
    );
  }

  if (!opening && app && (screen?.ready || app.fallback === "active") && (app.state === "closed" || app.state === "missing")) {
    return (
      <div className="flex min-h-32 flex-col items-center justify-center gap-2 rounded-xl bg-inset p-4 text-center text-[13px]">
        <button type="button" onClick={() => void openApp(app.fallback === "active" ? "backup" : "open")} className="ui-button ui-button-md">
          {t(app.state === "missing" ? "computer.android.installApp" : "computer.android.openApp", { app: app.label })}
        </button>
        {otherDisplay}
        {error && <div role="alert" className="text-danger">{error}</div>}
      </div>
    );
  }

  return (
    <div className="flex min-h-32 flex-col items-center justify-center gap-2 rounded-xl bg-inset p-4 text-center text-[13px] text-ink-secondary">
      <span role="status" className="flex items-center gap-2">
        {screen === undefined || opening || app?.state === "starting" ? (
          <><Loader2 size={16} aria-hidden="true" className="motion-safe:animate-spin" /> {t("computer.waitingFrame")}</>
        ) : app?.state === "busy" ? t(app.virtual ? "computer.android.displaysBusy" : "computer.android.appBusy") : t("computer.android.emulatorOffline", { name: screen.name })}
      </span>
      {!opening && otherDisplay}
      {error && <div role="alert" className="text-danger">{error}</div>}
    </div>
  );
}

export function AndroidPanel({ botId, name, usb, serverPhones }: {
  botId: string;
  name?: string;
  usb: AndroidUsbDevicesStatus;
  serverPhones: boolean;
}) {
  const [source, setSource] = useState("emulator");
  const hasUsb = usb.devices.length > 0;
  if (!name) return <AndroidDevicePanel status={usb} serverPhones={serverPhones} />;
  return (
    <div className="flex flex-1 flex-col gap-3 pb-4">
      {hasUsb && (
        <Select value={source} onChange={(event) => setSource(event.target.value)} aria-label={t("computer.tab.android")} className="w-full shrink-0">
          <option value="emulator">{name}</option>
          <option value="usb">{t("computer.android.usb")}</option>
        </Select>
      )}
      {source === "usb" && hasUsb
        ? <AndroidDevicePanel status={usb} serverPhones={serverPhones} />
        : <EmulatorScreen key={botId} botId={botId} name={name} />}
    </div>
  );
}
