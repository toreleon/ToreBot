import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { ANDROID_TINDER_PROFILE_IMAGE } from "../../shared/android-emulator.ts";
import { ATTACHMENTS_DIR } from "../attachments.ts";
import type { ParkedTurnAttachment } from "../host/turn-attachments.ts";
import { openMessageFile } from "../message-file.ts";
import { TINDER_PHOTO_EXTENSIONS, TINDER_PHOTO_MAX_BYTES } from "../phone-screen/tinder-photo-upload.ts";
import type { PhoneGateContext } from "./phone-gate.ts";
import { PASS } from "./table.ts";

async function readChatPhoto(path: string): Promise<Buffer | null> {
  const file = await openMessageFile(path, [ATTACHMENTS_DIR], TINDER_PHOTO_MAX_BYTES).catch(() => null);
  return file ? file.handle.readFile().catch(() => null).finally(() => file.handle.close()) : null;
}

export async function tinderProfileImage(
  ctx: PhoneGateContext,
  imagesForTurn: () => readonly ParkedTurnAttachment[],
  imagesOnMessage: (messageId: string) => readonly ParkedTurnAttachment[],
): Promise<typeof PASS | void> {
  if (ctx.method !== "POST" || ctx.path !== ANDROID_TINDER_PROFILE_IMAGE) return PASS;
  ctx.requireActive();
  if (!ctx.personTurn) return ctx.json(ctx.res, 403, { error: "Ask Tinder Bot to update your profile in a chat." });
  const { index, messageId, sha256 } = (await ctx.readBody() ?? {}) as { index?: unknown; messageId?: unknown; sha256?: unknown };
  if (index !== undefined && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1)) {
    return ctx.json(ctx.res, 400, { error: "Pass a positive image index." });
  }
  const fromChat = messageId !== undefined || sha256 !== undefined;
  if (fromChat && (typeof messageId !== "string" || !/^[\w-]{1,128}$/u.test(messageId) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256))) {
    return ctx.json(ctx.res, 400, { error: "Select the chat message and the approved image’s SHA-256 checksum." });
  }
  const images = (typeof messageId === "string" ? imagesOnMessage(messageId) : imagesForTurn())
    .filter((image) => image.kind === "image" && !image.fromTool);
  const image = index === undefined ? images.at(-1) : images[index - 1];
  if (!image) return ctx.json(ctx.res, 404, { error: fromChat ? "The selected image is unavailable in this chat." : "Edit your photo in this chat turn, then select its generated result." });
  if (!TINDER_PHOTO_EXTENSIONS[image.mime]) return ctx.json(ctx.res, 400, { error: "Use a JPEG, PNG or WebP photo." });
  const bytes = fromChat ? await readChatPhoto(image.path) : await readFile(image.path).catch(() => null);
  if (!bytes) return ctx.json(ctx.res, 404, { error: "The selected photo file is no longer available." });
  if (!bytes.length || bytes.length > TINDER_PHOTO_MAX_BYTES) return ctx.json(ctx.res, 400, { error: "Use a photo of up to 10 MB." });
  if (fromChat && createHash("sha256").update(bytes).digest("hex") !== sha256) {
    return ctx.json(ctx.res, 409, { error: "The selected file differs from the approved photo." });
  }
  ctx.requireActive();
  if (ctx.signal.aborted) return;
  ctx.res.writeHead(200, { "content-type": image.mime, "content-length": bytes.length, "cache-control": "no-store",
    "x-openmaus-image-id": basename(image.path) });
  ctx.res.end(bytes);
}
