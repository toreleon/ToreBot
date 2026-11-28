import { createHash } from "node:crypto";
import { ANDROID_TINDER_PROFILE } from "../../shared/android-emulator.ts";
import type { UiNode } from "../drivers/phone-proxy.ts";
import { cropAndroidScreenshot } from "./android-screenshot.ts";
import { compositeTinderPhoto, protectedPhotoRegion } from "./tinder-photo-composite.ts";
import { loadTinderPhoto, type TinderPhotoSource, type TinderPhotoUpload } from "./tinder-photo-upload.ts";

const TINDER = "com.tinder";
const PICKERS = new Set(["com.google.android.photopicker", "com.google.android.providers.media.module", "com.android.providers.media.module"]);
const BIO_LIMIT = 500;
const MEDIA_SLOTS = 9;
const MAX_REFERENCE_PHOTOS = 4;
const MAX_REFERENCE_BYTES = 6 * 1024 * 1024;
const ACTIONS = ["read", "set_bio", "crop_photo", "prepare_photo_edit", "compose_photo_edit", "add_photo"] as const;

const TINDER_PROFILE_TOOL = {
  name: ANDROID_TINDER_PROFILE,
  inputSchema: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: ACTIONS },
      include_images: { type: "boolean", description: "For read, include up to four photos from the signed-in person's own Tinder preview. The photos.pages array maps the images to carousel pages." },
      bio: { type: "string", minLength: 1, maxLength: BIO_LIMIT, description: "Exact bio to save for set_bio." },
      photo_page: { type: "integer", minimum: 1, maximum: MEDIA_SLOTS, description: "The original photo's page in Tinder's own profile preview." },
      crop: { type: "array", minItems: 4, maxItems: 4, items: { type: "number", minimum: 0, maximum: 1 }, description: "The [left, top, right, bottom] fractions of the reference image to keep. Use the same crop in prepare_photo_edit and compose_photo_edit. Both use the whole preview by default." },
      source_sha256: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Copy sourceSha256 from prepare_photo_edit into compose_photo_edit to verify the source is the same photo." },
      protected_region: { type: "array", minItems: 3, maxItems: 24, items: { type: "array", minItems: 2, maxItems: 2, items: { type: "number", minimum: 0, maximum: 1 } }, description: "For compose_photo_edit, ordered [x, y] fractions outlining the source subject, including all of the head, ears, hair, and visible body. The tool preserves pixels inside this outline and feathers on the outside." },
      save: { type: "boolean", description: "For crop_photo or compose_photo_edit, save the result in an empty slot. Omit or pass false for a preview in chat." },
      image_index: { type: "integer", minimum: 1, description: "For compose_photo_edit, an opaque PNG background generated in this turn. For add_photo, an image in the selected message or generated in the current turn. Indexes start at 1 and default to the last image." },
      image_message_id: { type: "string", description: "For add_photo after the person approves an existing preview, use the message ID of the image attachment in this chat." },
      image_sha256: { type: "string", pattern: "^[a-f0-9]{64}$", description: "The approved image attachment’s SHA-256 hash. Required with image_message_id." },
    },
  },
};

export function tinderProfileTool(autoSave: boolean) {
  return {
    ...TINDER_PROFILE_TOOL,
    description: [
      "Read or update the signed-in person's own Tinder profile. Start profile optimization with read and include_images: true to get the bio, photo slots, and images for editing. The tool can open Tinder and navigate to Profile.",
      autoSave
        ? "Automatic saving is enabled. A request to optimize or change this profile authorizes saving the requested changes in the same turn. Choose suitable edits and apply them directly. Show drafts in chat for a preview request."
        : "Save changes when the person asks to apply them.",
    "Use crop_photo for framing. For a generated edit that keeps the person's appearance, use prepare_photo_edit with a known original, generate a matching empty background with $imagegen, then use compose_photo_edit with the source hash and an outline around the whole subject. Compose preserves the source pixels inside the outline. Use save: true to apply an edit when authorized. Use add_photo with image_message_id and image_sha256 to upload an approved preview from this chat. An upload uses an empty slot.",
    ].join(" "),
  };
}

type Point = [number, number];
type ProfilePhone = {
  read(): Promise<readonly UiNode[]>;
  tap(point: Point): Promise<unknown>;
  screenshot(): Promise<Buffer>;
  openTinder(): Promise<unknown>;
  pasteBio(text: string, prepare: () => Promise<unknown>, confirm: () => Promise<UiNode>): Promise<UiNode>;
  selectBio(): Promise<unknown>;
  withPhoto: TinderPhotoUpload;
};

type BioEditor = { field: UiNode; bio: string; done: UiNode; close: UiNode };
type PhotoEditor = { filled: number; vacant: UiNode[]; back: UiNode };
type ProfileView = { tab?: UiNode; profile?: UiNode; bio?: BioEditor; photos?: PhotoEditor; back?: UiNode };
type PhotoPreview = { back: UiNode; next?: UiNode; previous?: UiNode; page: number; total: number; crop?: UiNode["bounds"] };
type ProfileResult = { data: Record<string, unknown>; sources?: Buffer[]; image?: Buffer };
type PickerPhotoConfirmation = { kind: "picker"; done: UiNode };
type TinderPhotoConfirmation = { kind: "editor"; done: UiNode } | { kind: "saved"; count: number };

const label = (node: UiNode) => (node.text || node.description).trim().toLowerCase();
const unique = (nodes: readonly UiNode[]) => nodes.length === 1 ? nodes[0] : undefined;
const hasLabel = (nodes: readonly UiNode[], name: string) => nodes.some((node) => label(node) === name);
const byId = (nodes: readonly UiNode[], id: string) => unique(nodes.filter((node) => node.id === id));

function visible(node: UiNode): boolean {
  const [left, top, right, bottom] = node.bounds;
  return !node.password && left < right && top < bottom;
}

const pickerNodes = (nodes: readonly UiNode[]) => nodes.filter((node) => PICKERS.has(node.packageName ?? "") && visible(node));
const tinderNodes = (nodes: readonly UiNode[]) => nodes.filter((node) => node.packageName === TINDER && visible(node));

function inside(node: UiNode, frame: UiNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent === frame) return true;
  }
  return false;
}

function button(node: UiNode | undefined, frame?: UiNode): UiNode | undefined {
  for (let row = node; row && row !== frame && row.packageName === node?.packageName; row = row.parent) {
    if (frame && !inside(row, frame)) return undefined;
    if (row.clickable && !row.disabled && visible(row)) return row;
  }
}

function namedButton(nodes: readonly UiNode[], name: string, frame?: UiNode): UiNode | undefined {
  const targets = nodes.filter((node) => node.className !== "android.widget.EditText" && label(node) === name)
    .map((node) => button(node, frame));
  return unique([...new Set(targets.filter((target) => target !== undefined))]);
}

function tap(phone: ProfilePhone, node: UiNode) {
  const [left, top, right, bottom] = node.bounds;
  return phone.tap([Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)]);
}

function editorScreen(nodes: readonly UiNode[], names: string[]) {
  const title = unique(nodes.filter((node) => node.className === "android.widget.TextView" && names.includes(label(node))));
  const root = title?.parent;
  return root?.className === "android.widget.ScrollView" ? { root, content: nodes.filter((node) => inside(node, root)) } : undefined;
}

function previewBack(nodes: readonly UiNode[]) {
  const title = unique(nodes.filter((node) => node.className === "android.widget.TextView" && label(node) === "preview profile"));
  return title && namedButton(nodes, "back");
}

function photoPreview(nodes: readonly UiNode[]): PhotoPreview | undefined {
  const tinder = tinderNodes(nodes);
  const back = previewBack(tinder);
  const carousel = byId(tinder, "com.tinder:id/recs_card_carousel");
  if (!back || !carousel) return;
  const card = unique(tinder.filter((node) => node.className === "androidx.cardview.widget.CardView" && inside(carousel, node)));
  const pager = /^(photo|video)\b.*?\b(\d+)\s+of\s+(\d+)$/iu.exec(card?.description.trim() ?? "");
  if (!pager || !card) return;
  const page = Number(pager[2]), total = Number(pager[3]);
  if (page < 1 || page > total || total > MEDIA_SLOTS) return;
  const gradient = byId(tinder.filter((node) => inside(node, card)), "com.tinder:id/tappy_rec_card_bottom_gradient_view");
  const [left, top, right, bottom] = carousel.bounds;
  const progressInset = Math.ceil((right - left) * 0.05);
  const cropBottom = Math.min(gradient?.bounds[1] ?? top, bottom);
  const crop: UiNode["bounds"] | undefined = pager[1]!.toLowerCase() === "photo" &&
    right - left >= 160 && cropBottom - top - progressInset >= 200 ? [left, top + progressInset, right, cropBottom] : undefined;
  const pages = tinder.filter((node) => inside(node, carousel) && !node.disabled);
  const next = unique(pages.filter((node) => label(node) === "next media"));
  const previous = unique(pages.filter((node) => label(node) === "previous media"));
  return { back, next, previous, page, total, crop };
}

function profileView(nodes: readonly UiNode[]): ProfileView {
  const tinder = tinderNodes(nodes);
  const bioEditor = editorScreen(tinder, ["add bio", "edit bio"]);
  if (bioEditor) {
    const { root, content } = bioEditor;
    const field = unique(content.filter((node) => node.className === "android.widget.EditText" && !node.disabled));
    const counter = unique(content.filter((node) => node.className === "android.widget.TextView" && /^\d+\s*\/\s*500$/u.test(node.text)));
    const done = namedButton(content, "done", root);
    const close = namedButton(content, "close icon", root);
    if (field && counter && done && close) {
      return { bio: { field, bio: Number.parseInt(counter.text, 10) === 0 ? "" : field.text, done, close } };
    }
    return {};
  }
  const photoEditor = editorScreen(tinder, ["my photos"]);
  if (photoEditor) {
    const { root, content } = photoEditor;
    const back = namedButton(content, "back", root);
    const filled = content.filter((node) => label(node) === "delete photo");
    const vacant = content.filter((node) => label(node) === "add photo" && node.className === "android.widget.Button" && node.clickable && !node.disabled);
    if (back && filled.length + vacant.length === MEDIA_SLOTS) return { photos: { filled: filled.length, vacant, back } };
    return {};
  }
  const nav = byId(tinder, "com.tinder:id/main_tab_layout");
  const tab = nav && byId(tinder.filter((node) => inside(node, nav)), "com.tinder:id/action_profile");
  const detail = byId(tinder, "com.tinder:id/user_rec_sparks_profile");
  const chat = byId(tinder, "com.tinder:id/chatRootContainer");
  const toolbar = chat && byId(tinder.filter((node) => inside(node, chat)), "com.tinder:id/chatToolbar");
  const back = previewBack(tinder) ??
    (detail && namedButton(tinder, "close profile", detail)) ??
    (toolbar && button(byId(tinder.filter((node) => inside(node, toolbar)), "com.tinder:id/navigationView"), toolbar));
  return { tab: tab?.clickable && !tab.disabled ? tab : undefined, profile: byId(tinder, "com.tinder:id/profile_tab_content"), back };
}

async function findOnScreen<T>(phone: ProfilePhone, find: (nodes: readonly UiNode[]) => T | undefined): Promise<T | undefined> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const nodes = await phone.read().catch((failure: unknown) => {
      if (failure instanceof Error && /could not get idle state|null root node returned/iu.test(failure.message)) return [];
      throw failure;
    });
    const match = find(nodes);
    if (match !== undefined) return match;
  }
}

async function waitFor<T>(phone: ProfilePhone, find: (nodes: readonly UiNode[]) => T | undefined, error: string): Promise<T> {
  const match = await findOnScreen(phone, find);
  if (match === undefined) throw new Error(error);
  return match;
}

const ownSummary = (nodes: readonly UiNode[]) => profileView(nodes).profile ? nodes : undefined;

async function openSummary(phone: ProfilePhone, nodes: readonly UiNode[]): Promise<readonly UiNode[]> {
  let current = profileView(nodes);
  const back = current.bio?.close ?? current.photos?.back ?? current.back;
  if (!current.profile && back) {
    await tap(phone, back);
    nodes = await waitFor(phone, (ui) => {
      const view = profileView(ui);
      return view.profile || view.tab ? ui : undefined;
    }, "Tinder’s main tabs did not open.");
    current = profileView(nodes);
  }
  if (current.profile) return nodes;
  if (!current.tab) throw new Error("Open Tinder’s Profile tab on the Phone and try again.");
  await tap(phone, current.tab);
  return waitFor(phone, ownSummary, "Tinder’s Profile tab did not open.");
}

async function tinderScreen(phone: ProfilePhone, initial?: readonly UiNode[]): Promise<readonly UiNode[]> {
  let nodes = initial ?? await waitFor(phone, (ui) => ui.length ? ui : undefined, "Tinder’s screen is unavailable. Open Tinder on the Phone and try again.");
  if (!nodes.some((node) => node.packageName === TINDER) && !nodes.some((node) => node.password)) {
    await phone.openTinder();
    nodes = await waitFor(phone, (ui) => ui.some((node) => node.packageName === TINDER) ? ui : undefined, "Tinder did not open on the Phone.");
  }
  return nodes;
}

async function openEditor<K extends "bio" | "photos">(phone: ProfilePhone, key: K, initial?: readonly UiNode[]): Promise<NonNullable<ProfileView[K]>> {
  let nodes = await tinderScreen(phone, initial);
  const current = profileView(nodes);
  if (current[key]) return current[key];
  nodes = await openSummary(phone, nodes);
  const profile = profileView(nodes).profile!;
  const content = nodes.filter((node) => node.packageName === TINDER && inside(node, profile) && visible(node));
  const entry = namedButton(content, key === "bio" ? "about me" : "edit", profile);
  if (!entry) throw new Error(key === "bio" ? "The About me control is unavailable." : "The My Photos control is unavailable.");
  await tap(phone, entry);
  return waitFor<NonNullable<ProfileView[K]>>(phone, (ui) => {
    const editor = profileView(ui)[key];
    return editor || undefined;
  }, `Tinder’s ${key === "bio" ? "bio" : "photo"} editor did not open.`);
}

async function openPhotoPreview(phone: ProfilePhone, summary: readonly UiNode[]): Promise<PhotoPreview | undefined> {
  const profile = profileView(summary).profile!;
  const entry = namedButton(tinderNodes(summary), "preview", profile);
  if (!entry) return;
  await tap(phone, entry);
  return findOnScreen(phone, photoPreview);
}

async function capturePreviewPhoto(phone: ProfilePhone, current: PhotoPreview, bounds: UiNode["bounds"], maxEdge: number) {
  const raw = await phone.screenshot();
  const frame = await waitFor(phone, (ui) => {
    const next = photoPreview(ui);
    return next && next.page === current.page && next.total === current.total &&
      next.crop?.every((coordinate, i) => coordinate === current.crop?.[i]) ? next : undefined;
  }, "The profile preview changed while capturing a photo.");
  return { frame, png: cropAndroidScreenshot(raw, bounds, maxEdge) };
}

async function selectPreviewPage(phone: ProfilePhone, frame: PhotoPreview, page: number) {
  const target = page > frame.page ? frame.next : frame.previous;
  if (!target) return;
  await tap(phone, target);
  return findOnScreen(phone, (ui) => {
    const next = photoPreview(ui);
    return next && next.page === page && next.total === frame.total ? next : undefined;
  });
}

async function readProfilePhotos(phone: ProfilePhone, editor: BioEditor): Promise<ProfileResult> {
  const { bio } = editor;
  await tap(phone, editor.close);
  const summary = await waitFor(phone, ownSummary, "Tinder’s Profile tab did not open.");
  let frame = await openPhotoPreview(phone, summary);
  if (!frame) return { data: { bio, photos: { pages: [], error: "Tinder’s own profile photo preview is unavailable." } } };

  const total = frame.total;
  const pages: number[] = [];
  const sources: Buffer[] = [];
  let bytes = 0;
  while (frame && pages.length < MAX_REFERENCE_PHOTOS) {
    const current: PhotoPreview = frame;
    const crop = current.crop;
    if (crop) {
      const captured = await capturePreviewPhoto(phone, current, crop, 1024);
      frame = captured.frame;
      const { png } = captured;
      if (bytes + png.byteLength > MAX_REFERENCE_BYTES) break;
      bytes += png.byteLength;
      pages.push(frame.page);
      sources.push(png);
    }
    if (!frame.next || frame.page === total || pages.length === MAX_REFERENCE_PHOTOS) break;
    frame = await selectPreviewPage(phone, frame, current.page + 1);
  }
  if (frame) await tap(phone, frame.back);
  return { data: { bio, photos: { source: "Tinder profile preview", total, emptySlots: MEDIA_SLOTS - total, pages } }, sources };
}

function cropFractions(value: unknown): UiNode["bounds"] {
  if (!Array.isArray(value) || value.length !== 4 || value.some((edge) =>
    typeof edge !== "number" || !Number.isFinite(edge) || edge < 0 || edge > 1)) {
    throw new Error("Pass crop fractions as [left, top, right, bottom] from 0 to 1.");
  }
  const [left, top, right, bottom] = value as UiNode["bounds"];
  if (left >= right || top >= bottom) throw new Error("Choose a crop with positive width and height.");
  return [left, top, right, bottom];
}

async function captureOriginalPhoto(phone: ProfilePhone, page: number, crop: UiNode["bounds"]) {
  const nodes = await tinderScreen(phone);
  let frame = photoPreview(nodes) ?? await openPhotoPreview(phone, await openSummary(phone, nodes));
  if (!frame || page > frame.total) throw new Error("The selected page is unavailable in Tinder’s own profile preview.");
  while (frame.page !== page) {
    const next = await selectPreviewPage(phone, frame, frame.page + Math.sign(page - frame.page));
    if (!next) throw new Error("Tinder did not open the selected photo page.");
    frame = next;
  }
  if (!frame.crop) throw new Error("Choose an available photo page from Tinder’s own profile preview.");
  const [left, top, right, bottom] = frame.crop;
  const x = (fraction: number) => left + Math.round((right - left) * fraction);
  const y = (fraction: number) => top + Math.round((bottom - top) * fraction);
  const bounds: UiNode["bounds"] = [x(crop[0]), y(crop[1]), x(crop[2]), y(crop[3])];
  if (bounds[2] - bounds[0] < 160 || bounds[3] - bounds[1] < 200) throw new Error("Choose a wider crop to keep enough detail in the photo.");
  const captured = await capturePreviewPhoto(phone, frame, bounds, Infinity);
  await tap(phone, captured.frame.back);
  const summary = await waitFor(phone, ownSummary, "Tinder’s Profile tab did not open.");
  return { png: captured.png, preview: { summary, count: frame.total } };
}

const photoHash = (png: Buffer) => createHash("sha256").update(png).digest("hex");

function photoPage(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MEDIA_SLOTS) {
    throw new Error("Pass a valid photo_page from your own profile preview.");
  }
  return value;
}

function imageIndex(value: unknown): number | undefined {
  if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
    throw new Error("Pass a positive image_index or omit it to use the most recent image.");
  }
  return value;
}

function savePhoto(value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean") throw new Error("Pass true to save or false to preview the image.");
  return value === true;
}

async function composePhotoEdit(phone: ProfilePhone, args: Record<string, unknown>): Promise<ProfileResult> {
  const page = photoPage(args.photo_page);
  const crop = cropFractions(args.crop ?? [0, 0, 1, 1]);
  const outline = protectedPhotoRegion(args.protected_region);
  const save = savePhoto(args.save);
  const fingerprint = args.source_sha256;
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error("Pass the source hash from prepare_photo_edit.");
  const background = await loadTinderPhoto(imageIndex(args.image_index));
  const { png, preview } = await captureOriginalPhoto(phone, page, crop);
  if (photoHash(png) !== fingerprint) throw new Error("Tinder’s source photo changed. Prepare the original again before composing the edit.");
  const { png: image, ...stats } = compositeTinderPhoto(png, background.bytes, outline);
  const saved = save ? await addPhoto(phone, image, preview) : {};
  return { data: { edit: "background", photoPage: page, ...stats, ...saved }, image };
}

async function saveBio(phone: ProfilePhone, bio: string) {
  const editor = await openEditor(phone, "bio");
  let done = editor.done;
  if (editor.bio !== bio) {
    if (!editor.field.focused) await tap(phone, editor.field);
    done = await phone.pasteBio(bio, async () => {
      await waitFor(phone, (ui) => {
        const current = profileView(ui).bio;
        return current?.field.focused && current.bio === editor.bio ? current : undefined;
      }, "Tinder’s bio field is no longer focused.");
      if (editor.bio) await phone.selectBio();
    }, () => waitFor(phone, (ui) => {
      const current = profileView(ui).bio;
      return current?.field.focused && current.bio === bio ? current.done : undefined;
    }, "Tinder did not show the requested bio. It was left open for review."));
  }
  await tap(phone, done);
  const own = await waitFor(phone, (ui) => profileView(ui).profile ? ui : undefined, "Tinder did not return to your profile after tapping Done. Check the Phone before retrying.");
  const saved = await openEditor(phone, "bio", own);
  if (saved.bio !== bio) throw new Error("Tinder’s saved bio differs from the requested text.");
  return { bio: saved.bio, saved: true };
}

function pickerPhotoConfirmation(ui: readonly UiNode[], album: string): PickerPhotoConfirmation | undefined {
  const nodes = pickerNodes(ui);
  const singleSelection = /^1\s+(?:photos?\s+or\s+videos?|photos?|videos?|items?)\s+selected$/iu;
  if (!hasLabel(nodes, album) || !nodes.some((node) =>
    singleSelection.test(node.text.trim()) || singleSelection.test(node.description.trim()))) return;
  const done = namedButton(nodes, "done");
  if (done) return { kind: "picker", done };
}

function uploadedPhotoCount(ui: readonly UiNode[], previousCount: number): number | undefined {
  const count = profileView(ui).photos?.filled;
  if (count === previousCount + 1) return count;
}

function tinderPhotoConfirmation(ui: readonly UiNode[], previousCount: number): TinderPhotoConfirmation | undefined {
  const count = uploadedPhotoCount(ui, previousCount);
  if (count !== undefined) return { kind: "saved", count };

  const nodes = tinderNodes(ui);
  const review = byId(nodes, "com.tinder:id/camera_review_container");
  const editPhotos = nodes.some((node) => node.className === "android.widget.TextView" && label(node) === "edit photos") &&
    hasLabel(nodes, "add caption");
  const done = button(byId(nodes, "com.tinder:id/add_photo_done_button")) ??
    (review && button(byId(nodes, "com.tinder:id/camera_review_done"), review)) ??
    (editPhotos ? namedButton(nodes, "done") : undefined);
  if (done) return { kind: "editor", done };
}

async function addPhoto(phone: ProfilePhone, source: TinderPhotoSource, preview?: { summary: readonly UiNode[]; count: number }) {
  const editor = await openEditor(phone, "photos", preview?.summary);
  if (preview && editor.filled !== preview.count) throw new Error("The profile photo count changed. Read your own profile again before saving a crop.");
  if (!editor.vacant.length) throw new Error("All photo slots are filled. Choose an existing photo to remove in Tinder before adding another.");
  const count = await phone.withPhoto(source, async (staged) => {
    const latest = await waitFor(phone, (ui) => profileView(ui).photos, "The My Photos screen is unavailable.");
    const slot = latest.filled === editor.filled ? latest.vacant[0] : undefined;
    if (!slot) throw new Error("The My Photos screen changed. Check the Phone and try again.");
    await tap(phone, slot);
    const upload = await waitFor(phone, (ui) => {
      const nodes = tinderNodes(ui);
      return hasLabel(nodes, "add media") ? namedButton(nodes, "upload from library") : undefined;
    }, "Tinder’s Upload from library action is unavailable.");
    await tap(phone, upload);
    const albums = await waitFor(phone, (ui) => {
      const nodes = pickerNodes(ui);
      return hasLabel(nodes, "photos") ? namedButton(nodes, "albums") : undefined;
    }, "Android’s Albums picker is unavailable.");
    await tap(phone, albums);
    const album = staged.album.toLowerCase();
    const albumButton = await waitFor(phone, (ui) => namedButton(pickerNodes(ui), album),
      `Android’s ${staged.album} album is unavailable.`);
    await tap(phone, albumButton);
    const image = await waitFor(phone, (ui) => {
      const nodes = pickerNodes(ui);
      if (!hasLabel(nodes, album)) return undefined;
      return button(unique(nodes.filter((node) => /^photo taken on\s+\S/iu.test(node.description))));
    }, `Android did not show a single photo in ${staged.album}.`);
    await staged.verify();
    staged.markSubmitted();
    await tap(phone, image);

    const tinderConfirmation = (ui: readonly UiNode[]) => tinderPhotoConfirmation(ui, editor.filled);
    let outcome = await waitFor(phone, (ui) => pickerPhotoConfirmation(ui, album) ?? tinderConfirmation(ui),
      "Android did not confirm a single photo selection. Check the Phone before trying again.");
    if (outcome.kind === "picker") {
      await staged.verify();
      await tap(phone, outcome.done);
      outcome = await waitFor(phone, tinderConfirmation,
        "Tinder did not open the photo editor or confirm the upload. Check the Phone before trying again.");
    }
    if (outcome.kind === "saved") return outcome.count;
    await tap(phone, outcome.done);
    return waitFor(phone, (ui) => uploadedPhotoCount(ui, editor.filled),
      "Tinder did not show the photo in My Photos. Check the Phone before trying again.");
  });
  return { added: true, photoCount: count };
}

export async function manageTinderProfile(args: Record<string, unknown>, phone: ProfilePhone): Promise<ProfileResult> {
  if (args.action === "read") {
    const editor = await openEditor(phone, "bio");
    return args.include_images === true ? readProfilePhotos(phone, editor) : { data: { bio: editor.bio } };
  }
  if (args.action === "set_bio") {
    const bio = typeof args.bio === "string" ? args.bio.replace(/\r\n?/gu, "\n") : "";
    if (!bio.trim() || bio.length > BIO_LIMIT || [...bio].some((char) => char !== "\n" && (char < " " || char === "\x7f"))) {
      throw new Error("Enter a bio of 1 to 500 characters.");
    }
    return { data: await saveBio(phone, bio) };
  }
  if (args.action === "crop_photo") {
    const page = photoPage(args.photo_page), crop = cropFractions(args.crop), save = savePhoto(args.save);
    const { png, preview } = await captureOriginalPhoto(phone, page, crop);
    const saved = save ? await addPhoto(phone, png, preview) : {};
    return { data: { edit: "crop", photoPage: page, crop, ...saved }, image: png };
  }
  if (args.action === "prepare_photo_edit") {
    const page = photoPage(args.photo_page), crop = cropFractions(args.crop ?? [0, 0, 1, 1]);
    const { png } = await captureOriginalPhoto(phone, page, crop);
    return { data: { photoPage: page, crop, sourceSha256: photoHash(png), width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, sources: [png] };
  }
  if (args.action === "compose_photo_edit") return composePhotoEdit(phone, args);
  if (args.action === "add_photo") {
    const index = imageIndex(args.image_index);
    const { image_message_id: messageId, image_sha256: sha256 } = args;
    if (messageId === undefined && sha256 === undefined) return { data: await addPhoto(phone, index) };
    if (typeof messageId !== "string" || !/^[\w-]{1,128}$/u.test(messageId) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256)) {
      throw new Error("Pass image_message_id and image_sha256 for the approved chat attachment.");
    }
    return { data: await addPhoto(phone, { messageId, sha256, index }) };
  }
  throw new Error(`Choose one of ${ACTIONS.join(", ")}.`);
}
