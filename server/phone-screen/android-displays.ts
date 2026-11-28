type Run = (args: string[]) => Promise<Buffer>;

/** The logical display ID used by WindowManager and input differs from the SurfaceFlinger ID used by Android 16 screencap. */
export async function findCaptureDisplay(run: Run, displayId: number): Promise<string> {
  const logical = (await run(["shell", "dumpsys", "display"])).toString("utf8");
  const sections = logical.split(/^ {2}Display (\d+):[ \t]*\r?$/m);
  let key: string | undefined;
  for (let i = 1; i < sections.length; i += 2) {
    if (Number(sections[i]) !== displayId) continue;
    key = /^\s*mPrimaryDisplayDevice=scrcpy\((virtual:com\.android\.shell,\d+,scrcpy,\d+)\)\s*$/m.exec(sections[i + 1])?.[1];
    break;
  }
  if (key) {
    const surface = (await run(["shell", "dumpsys", "SurfaceFlinger", "--display-id"])).toString("utf8");
    for (const line of surface.split(/\r?\n/)) {
      const match = /^Display (\d+) \(Virtual display\):.*\buniqueId="([^"]+)"/.exec(line);
      if (match?.[2] === key) return match[1];
    }
  }
  throw new Error("Android could not identify the assigned virtual display for capture.");
}
