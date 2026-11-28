import { useEffect, useRef, useState } from "react";
import { Hand, Loader2, Maximize2, Minimize2, Power } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { createPhoneStreamClient, PHONE_STREAM_CLOSE, type PhoneStreamClient, type PhoneStreamView } from "@/lib/phone-stream-client";
import { ANDROID_KEY_NAMES, AndroidKeyButton, AndroidNavButtons, fittedUnitPoint } from "./android-device-parts";

type Press = { pointerId: number; x: number; y: number; moveFrame: number | null };

const CONNECTING: PhoneStreamView = { status: { kind: "connecting" }, frame: null, held: false };

export function PhoneScreenPanel({ serial, name, path, virtual, fitPanel = false }: {
  serial: string;
  name: string;
  path?: string;
  virtual?: boolean;
  fitPanel?: boolean;
}) {
  const viewerRef = useRef<HTMLDialogElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clientRef = useRef<PhoneStreamClient | null>(null);
  const viewRef = useRef(CONNECTING);
  const textRef = useRef<HTMLInputElement>(null);
  const pressRef = useRef<Press | null>(null);
  const composingRef = useRef(false);
  const [view, setView] = useState(CONNECTING);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const client = createPhoneStreamClient({ serial, canvas, path }, (next) => {
      viewRef.current = next;
      setView(next);
    });
    clientRef.current = client;
    return () => {
      clientRef.current = null;
      client.stop();
    };
  }, [serial, path, attempt]);

  const drives = (shown: PhoneStreamView) => shown.held && shown.status.kind === "live";
  const driver = () => (drives(viewRef.current) ? clientRef.current : null);

  const videoPoint = (event: React.PointerEvent<HTMLDivElement>, clampToPicture = false) => {
    const frame = viewRef.current.frame;
    const unit = frame && fittedUnitPoint(event.currentTarget.getBoundingClientRect(), frame, event, clampToPicture);
    if (!frame || !unit) return null;
    return {
      x: Math.min(frame.width - 1, Math.floor(unit.x * frame.width)),
      y: Math.min(frame.height - 1, Math.floor(unit.y * frame.height)),
    };
  };

  const lift = (event: React.PointerEvent<HTMLDivElement>, at: { x: number; y: number } | null) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    pressRef.current = null;
    if (press.moveFrame !== null) cancelAnimationFrame(press.moveFrame);
    driver()?.touch("up", (at ?? press).x, (at ?? press).y);
  };

  const keyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const client = driver();
    const movesFocusOut = event.key === "Tab" && event.shiftKey;
    if (!client || movesFocusOut || (expanded && event.key === "Escape") || event.metaKey || event.ctrlKey || event.altKey) return;
    const named = ANDROID_KEY_NAMES[event.key];
    if (named) {
      event.preventDefault();
      client.key(named);
    } else if ([...event.key].length === 1) {
      event.preventDefault();
      client.text(event.key);
    }
  };

  const sendText = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = textRef.current;
    const client = driver();
    if (!client || !field?.value || composingRef.current) return;
    client.text(field.value);
    field.value = "";
  };

  const { status, held } = view;
  const driving = drives(view);
  const streaming = status.kind === "connecting" || status.kind === "live";
  const fillsSpace = fitPanel || expanded;
  const resizeLabel = t(expanded ? "computer.android.restoreSize" : "computer.android.fitWindow");

  const toggleSize = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    if (viewer.open) viewer.close();
    else {
      viewer.showModal();
      setExpanded(true);
    }
  };

  return (
    <dialog
      ref={viewerRef}
      role={expanded ? undefined : "none"}
      aria-label={expanded ? name : undefined}
      onClose={(event) => setExpanded(event.currentTarget.open)}
      className={cn(
        "relative m-0 flex h-auto w-full max-w-none flex-1 flex-col gap-3 bg-panel p-0 text-ink",
        "open:fixed open:inset-0 open:h-full open:max-h-none open:overflow-y-auto",
        "open:pb-[max(1rem,env(safe-area-inset-bottom))] open:pt-[max(1rem,env(safe-area-inset-top))]",
        "open:pl-[max(1rem,env(safe-area-inset-left))] open:pr-[max(1rem,env(safe-area-inset-right))]",
      )}
    >
      {(fillsSpace || streaming) && (
        <div className="flex shrink-0 items-center gap-2">
          <div className="min-w-0 flex-1">
            {fillsSpace && <div className="truncate text-[13px] font-medium text-ink" title={name} dir="auto">{name}</div>}
            {streaming && (
              <span role="status" className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                {held && <span className="size-1.5 rounded-full bg-success" />}
                {t(held ? "computer.inControl" : "computer.android.watching")}
              </span>
            )}
          </div>
          {streaming && (
            <button
              onClick={() => (held ? clientRef.current?.handBack() : clientRef.current?.take())}
              disabled={status.kind !== "live"}
              className="ui-button ui-button-md shrink-0"
            >
              <Hand size={16} aria-hidden="true" /> {t(held ? "computer.handBack" : "computer.takeControl")}
            </button>
          )}
          {(streaming || expanded) && (
            <button type="button" className="ui-icon-button shrink-0" aria-label={resizeLabel} title={resizeLabel} onClick={toggleSize}>
              {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
            </button>
          )}
        </div>
      )}

      <div
        role="application"
        aria-label={t("computer.android.screenAria", { name })}
        tabIndex={0}
        onKeyDown={keyDown}
        onPointerDown={(event) => {
          const client = driver();
          const point = videoPoint(event);
          if (!client || !point || pressRef.current || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.focus();
          pressRef.current = { pointerId: event.pointerId, ...point, moveFrame: null };
          client.touch("down", point.x, point.y);
        }}
        onPointerMove={(event) => {
          const press = pressRef.current;
          const point = videoPoint(event, true);
          if (!press || press.pointerId !== event.pointerId || !point) return;
          press.x = point.x;
          press.y = point.y;
          press.moveFrame ??= requestAnimationFrame(() => {
            press.moveFrame = null;
            if (pressRef.current === press) driver()?.touch("move", press.x, press.y);
          });
        }}
        onPointerUp={(event) => lift(event, videoPoint(event, true))}
        onPointerCancel={(event) => lift(event, null)}
        onLostPointerCapture={(event) => lift(event, null)}
        className={cn(
          "relative flex w-full touch-none items-center justify-center overflow-hidden overscroll-none rounded-xl bg-inset outline-none focus-visible:ring-2 focus-visible:ring-focus",
          fillsSpace ? "min-h-40 flex-1" : "h-[min(36rem,56dvh)]",
          driving && "cursor-pointer",
        )}
      >
        <canvas ref={canvasRef} className={cn("pointer-events-none absolute inset-0 h-full w-full select-none object-contain", status.kind !== "live" && "opacity-40")} />
        {status.kind !== "live" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-[12px] text-ink-secondary">
            {status.kind === "connecting" ? (
              <span role="status" className="flex items-center gap-2">
                <Loader2 size={16} aria-hidden="true" className="motion-safe:animate-spin" />
                {t("computer.waitingFrame")}
              </span>
            ) : status.kind === "closed" ? (
              <>
                <span role="alert">{status.reason || t("computer.android.liveStopped")}</span>
                {status.code === PHONE_STREAM_CLOSE.failed && (
                  <button
                    onClick={() => setAttempt((count) => count + 1)}
                    className="ui-button ui-button-md"
                  >
                    {t("computer.android.retry")}
                  </button>
                )}
              </>
            ) : (
              t("computer.android.liveUnsupported")
            )}
          </div>
        )}
      </div>

      {streaming && (
        <>
          <div className={cn("mx-auto grid w-full max-w-md shrink-0 gap-2", !virtual && "grid-cols-4")}>
            {virtual ? (
              <AndroidKeyButton onClick={() => driver()?.key("back")} disabled={!driving}>{t("computer.android.back")}</AndroidKeyButton>
            ) : (
              <>
                <AndroidNavButtons onKey={(key) => driver()?.key(key)} disabled={!driving} />
                <AndroidKeyButton onClick={() => driver()?.key("wakeup")} disabled={!driving}>
                  <Power size={16} aria-hidden="true" /> {t("computer.android.wake")}
                </AndroidKeyButton>
              </>
            )}
          </div>
          {view.inputError && <div role="alert" className="text-center text-[13px] text-danger">{t("computer.android.inputFailed")}</div>}
          <form onSubmit={sendText} className="mx-auto w-full max-w-md shrink-0">
            <input
              ref={textRef}
              type="text"
              dir="auto"
              autoComplete="off"
              disabled={!driving}
              aria-label={t("computer.android.textAria")}
              placeholder={t("computer.android.textPlaceholder")}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              className="h-8 w-full rounded-lg bg-inset px-3 text-[13px] text-ink outline-none placeholder:text-ink-secondary focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50"
            />
          </form>
        </>
      )}

      <div className="shrink-0 text-center text-[12px] text-ink-secondary">
        {t(path ? "computer.android.emulatorProtected" : "computer.android.secureNote")}
      </div>
    </dialog>
  );
}
