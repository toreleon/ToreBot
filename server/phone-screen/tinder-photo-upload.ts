import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ANDROID_TINDER_PROFILE_IMAGE } from "../../shared/android-emulator.ts";

export const TINDER_PHOTO_EXTENSIONS: Readonly<Record<string, string>> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
export const TINDER_PHOTO_MAX_BYTES = 10 * 1024 * 1024;

type Command = (args: string[]) => Promise<Buffer>;
type StagedPhoto = { album: string; verify(): Promise<void>; markSubmitted(): void };
type PhotoSelection = number | undefined | { messageId: string; sha256: string; index?: number };
export type TinderPhotoSource = PhotoSelection | Buffer;
export type TinderPhotoUpload = (source: TinderPhotoSource, upload: (photo: StagedPhoto) => Promise<number>) => Promise<number>;

const ALBUMS = [
  { name: "Camera", directory: "DCIM/Camera", where: "relative_path='DCIM/Camera/'" },
  { name: "Screenshots", directory: "Pictures/Screenshots", where: "relative_path LIKE '%Screenshots%'" },
] as const;
const query = (album: (typeof ALBUMS)[number]) => ["shell", "content", "query", "--uri", "content://media/external/images/media",
  "--projection", "_display_name:is_pending", "--where", `"${album.where}"`];
const mediaScan = (path: string) => ["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${path}`];

const DUPLICATE_PHOTO = "This photo was already submitted in this turn. Check My Photos for the result.";

function profileTurn(env: NodeJS.ProcessEnv) {
  const token = env.OMB_ANDROID_EMULATOR_TOKEN;
  const harness = env.OMB_HARNESS_URL;
  if (!token || !harness) throw new Error("Start a chat turn with Tinder Bot to edit a profile photo.");
  return { token, harness };
}

export async function loadTinderPhoto(selection: PhotoSelection, env = process.env, submitted?: ReadonlySet<string>) {
  const { token, harness } = profileTurn(env);
  const response = await fetch(new URL(ANDROID_TINDER_PROFILE_IMAGE, harness), {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(typeof selection === "object" ? selection : { index: selection }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error ?? "MausBot could not load the edited photo.");
  }
  const id = response.headers.get("x-openmaus-image-id");
  const ext = TINDER_PHOTO_EXTENSIONS[response.headers.get("content-type") ?? ""];
  const size = Number(response.headers.get("content-length"));
  if (!id || !ext || !Number.isSafeInteger(size) || size <= 0 || size > TINDER_PHOTO_MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("Use a JPEG, PNG or WebP photo of up to 10 MB.");
  }
  if (submitted?.has(id)) {
    await response.body?.cancel();
    throw new Error(DUPLICATE_PHOTO);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== size) throw new Error("MausBot received an incomplete photo.");
  return { id, ext, bytes };
}

export function tinderPhotoUpload(submitted: Set<string>, command: Command, cleanup: Command, env = process.env): TinderPhotoUpload {
  return async (source, upload) => {
    if (Buffer.isBuffer(source)) profileTurn(env);
    const { id, ext, bytes } = Buffer.isBuffer(source)
      ? { id: `png:${createHash("sha256").update(source).digest("hex")}`, ext: ".png", bytes: source }
      : await loadTinderPhoto(source, env, submitted);
    if (!bytes.length || bytes.length > TINDER_PHOTO_MAX_BYTES) throw new Error("Use a photo of up to 10 MB.");
    if (submitted.has(id)) throw new Error(DUPLICATE_PHOTO);
    const mediaIn = async (album: (typeof ALBUMS)[number]) => (await command(query(album))).toString("utf8").trim();
    let album: (typeof ALBUMS)[number] | undefined;
    for (const candidate of ALBUMS) {
      const rows = await mediaIn(candidate);
      if (!rows) throw new Error("Android’s media library is unavailable. Reopen the Phone and try again.");
      if (rows === "No result found.") {
        album = candidate;
        break;
      }
    }
    if (!album) throw new Error("Android’s Camera and Screenshots albums contain other images. The edited photo is available in the chat reply.");

    const directory = await mkdtemp(join(tmpdir(), "openmaus-tinder-"));
    const filename = `OpenMausBot-${randomUUID()}${ext}`;
    const local = join(directory, filename);
    const staged = `/sdcard/${album.directory}/${filename}`;
    const expected = `Row: 0 _display_name=${filename}, is_pending=0`;
    const stagedMedia = () => mediaIn(album);
    let copied = false;
    const verify = async () => {
      if (await stagedMedia() !== expected) throw new Error(`Android’s ${album.name} album changed during the upload.`);
    };
    try {
      await writeFile(local, bytes, { mode: 0o600 });
      copied = true;
      await command(["push", local, staged]);
      await command(mediaScan(staged));
      // Android 16 can list a transferred file in MediaStore while it is still pending and hidden from the picker.
      const deadline = Date.now() + 45_000;
      while (await stagedMedia() !== expected) {
        if (Date.now() >= deadline) throw new Error(`Android did not make the edited photo available in ${album.name}.`);
        await delay(500);
      }
      return await upload({ album: album.name, verify, markSubmitted: () => { submitted.add(id); } });
    } finally {
      await rm(directory, { force: true, recursive: true });
      if (copied) {
        // Security: cleanup may run after handoff and can touch only this call's randomly named staging file.
        await cleanup(["shell", "rm", "-f", staged]).then(() => cleanup(mediaScan(staged))).catch(() => {});
      }
    }
  };
}
