import type { PhoneUseBinding } from "../../shared/phone-use.ts";
import type { PhoneAppScope } from "./phone-use-config.ts";

type Shell = (args: string[]) => Promise<string>;

// ApplicationExitInfo.REASON_CRASH and REASON_CRASH_NATIVE on Android 11 and later.
const APP_CRASH_REASONS = ["4", "5"];

function appFromFocus(focused: string): PhoneAppScope | null {
  const entry = /(?:topResumedActivity|mResumedActivity|mCurrentFocus|mFocusedApp)[:=]\s*(?:ActivityRecord|Window)\{\S+\s+u(\d+)\s+([\w.]+)\//.exec(focused);
  return entry ? { androidUser: Number(entry[1]), packageName: entry[2] } : null;
}

export async function foregroundApp(run: Shell, displayId?: number): Promise<PhoneAppScope | null> {
  const focused = displayId === undefined ? await run(["shell", "dumpsys", "activity", "activities"])
    : displayWindow(displaySection(await run(["shell", "dumpsys", "window", "displays"]), displayId));
  return appFromFocus(focused);
}

function displaySection(report: string, displayId: number): string {
  const parts = report.split(/^\s*Display: mDisplayId=(\d+)\b/m);
  for (let index = 1; index < parts.length; index += 2) {
    if (Number(parts[index]) === displayId) return parts[index + 1];
  }
  return "";
}

function displayWindow(section: string, focusedApp = false): string {
  const focus = focusedApp ? undefined : /^\s*mCurrentFocus=Window\{[^\r\n]+/m.exec(section)?.[0];
  return focus ?? /^\s*mFocusedApp=ActivityRecord\{[^\r\n]+/m.exec(section)?.[0] ?? "";
}

function sameApp(active: PhoneAppScope | null, app: PhoneAppScope): boolean {
  return active?.androidUser === app.androidUser && active.packageName === app.packageName;
}

export async function displayAppPresence(run: Shell, app: PhoneAppScope, displayId: number): Promise<"focused" | "vacant" | "covered" | "unknown"> {
  const section = displaySection(await run(["shell", "dumpsys", "window", "displays"]), displayId);
  if (!section) return "unknown";
  if (sameApp(appFromFocus(displayWindow(section)), app)) return "focused";
  if (/^\s*mCurrentFocus=null[ \t]*\r?$/m.test(section) && /^\s*mFocusedApp=null[ \t]*\r?$/m.test(section)) return "vacant";
  return "covered";
}

export async function latestAppCrash(run: Shell, app: PhoneAppScope): Promise<string | null> {
  const report = await run(["shell", "dumpsys", "activity", "exit-info", app.packageName]);
  for (const entry of report.split(/^\s*ApplicationExitInfo #\d+:\s*$/m).slice(1)) {
    const process = /^\s*process=(\S+) reason=(\d+)\b/m.exec(entry);
    if (process?.[1] !== app.packageName || !APP_CRASH_REASONS.includes(process[2])) continue;
    const identity = /^\s*timestamp=([^\r\n]+?) pid=(\d+)\b[^\r\n]*?\buser=(\d+)\b/m.exec(entry);
    if (identity && Number(identity[3]) === app.androidUser) return `${identity[1]} pid=${identity[2]}`;
  }
  return null;
}

export async function appOnDisplay(run: Shell, app: PhoneAppScope, displayId: number): Promise<boolean> {
  const section = displaySection(await run(["shell", "dumpsys", "window", "displays"]), displayId);
  return sameApp(appFromFocus(displayWindow(section, true)), app);
}

export async function appInForeground(run: Shell, app: PhoneAppScope, displayId?: number): Promise<boolean> {
  return sameApp(await foregroundApp(run, displayId), app);
}

export async function appInstalled(run: Shell, app: PhoneAppScope): Promise<boolean> {
  return (await run(["shell", "pm", "path", "--user", String(app.androidUser), app.packageName])).startsWith("package:");
}

const shellWord = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function launcherActivity(run: Shell, app: PhoneAppScope): Promise<string> {
  const result = await run(["shell", "cmd", "package", "resolve-activity", "--brief", "--user", String(app.androidUser),
    "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-p", app.packageName]);
  const component = result.trim().split(/\r?\n/).at(-1) ?? "";
  const [owner, activity, extra] = component.split("/");
  if (owner !== app.packageName || extra !== undefined || !/^[\w.$]+$/.test(activity ?? "")) {
    throw new Error("The assigned app has no launcher activity on this Phone.");
  }
  return component.includes("$") ? shellWord(component) : component;
}

export async function openBoundApp(run: Shell, app: PhoneAppScope & Pick<PhoneUseBinding, "launchUrl">, displayId?: number): Promise<void> {
  if (displayId && await appOnDisplay(run, app, displayId)) return;
  const intent = app.launchUrl
    ? ["-a", "android.intent.action.VIEW", "-d", shellWord(app.launchUrl), "-p", app.packageName]
    : ["-n", await launcherActivity(run, app)];
  const display = displayId === undefined ? [] : ["--display", String(displayId)];
  const opened = await run(["shell", "am", "start", "-W", "--user", String(app.androidUser), ...display, ...intent]);
  if (!/^Status: ok\s*$/m.test(opened)) throw new Error("Android could not open the assigned app.");
}
