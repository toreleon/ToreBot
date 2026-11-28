import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { UiNode } from "../drivers/phone-proxy.ts";
import { cropAndroidScreenshot } from "./android-screenshot.ts";

const TINDER = "com.tinder";
const ID_PREFIX = `${TINDER}:id/`;
const FILE = "tinder-profiles.jsonl";
const CARDS = ["tappy_overlay_view", "recs_card_container", "discovery_cardview"];
const NAME = "recs_card_user_headline_name";
const AGE = "recs_card_user_headline_age";
const TITLE = "user_name_and_age";
const DISTANCE = ["distanceAwayText", "distance_element"];
const BIO = ["bio_variant2_bio_text", "bio_element"];
const DISTANCE_LABEL = /^(?:less than |more than )?(?:a|one|\d+(?:[.,]\d+)?\+?)\s*(?:kilometers?|kilometres?|km|miles?|mi)(?:\s+away)?$/i;

type ProfileIdentity = { name: string; age?: number };
type TinderProfile = ProfileIdentity & { distance?: string; bio?: string };
export type TinderProfileSwipe = "left" | "right";

const resourceId = (node: UiNode) => node.id.startsWith(ID_PREFIX) ? node.id.slice(ID_PREFIX.length) : node.id;
const uiLabel = (node: UiNode, maxLength: number) => (node.text || node.description).trim().slice(0, maxLength);

function textFor(nodes: readonly UiNode[], ids: readonly string[], maxLength: number): string[] {
  return [...new Set(nodes.filter((node) => ids.includes(resourceId(node)))
    .map((node) => uiLabel(node, maxLength)).filter(Boolean))];
}

function profileCard(node: UiNode): UiNode | undefined {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.packageName === TINDER && ancestor.id.startsWith(ID_PREFIX) &&
      CARDS.includes(ancestor.id.slice(ID_PREFIX.length))) return ancestor;
  }
}

function area({ bounds: [left, top, right, bottom] }: UiNode): number {
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function profileIdentity(nodes: readonly UiNode[], combinedTitle: boolean): ProfileIdentity | null {
  let names = textFor(nodes, [NAME], 100);
  let ages = textFor(nodes, [AGE], 8);
  if (!names.length && combinedTitle) {
    const [title, ...others] = textFor(nodes, [TITLE], 112);
    const combined = !others.length && title?.match(/^(.+?)[,\s]+(\d{2,3})$/);
    if (combined) {
      names = [combined[1]!.trim().slice(0, 100)];
      ages = [combined[2]!];
    }
  }
  if (names.length !== 1 || ages.length > 1) return null;
  const age = Number(ages[0]);
  return { name: names[0]!, ...(Number.isInteger(age) && age >= 18 && age <= 120 ? { age } : {}) };
}

export function visibleTinderProfile(nodes: readonly UiNode[]): TinderProfile | null {
  let visible = nodes.filter((node) =>
    node.packageName === TINDER && node.id.startsWith(ID_PREFIX) &&
    !node.password && node.className !== "android.widget.EditText" &&
    node.bounds[0] < node.bounds[2] && node.bounds[1] < node.bounds[3]);
  const cards = new Set<UiNode>();
  for (const node of visible) {
    if (node.id !== ID_PREFIX + NAME && node.id !== ID_PREFIX + TITLE) continue;
    const card = profileCard(node);
    if (card && area(card) > 0) cards.add(card);
  }
  const [front, next] = [...cards].sort((a, b) => area(b) - area(a));
  if (front && next && area(front) === area(next)) return null;
  if (front) visible = visible.filter((node) => node === front || profileCard(node) === front);

  const identity = profileIdentity(visible, Boolean(front) || visible.some((node) => CARDS.includes(resourceId(node))));
  if (!identity) return null;
  const distances = textFor(visible, DISTANCE, 100);
  const [distance, ...otherDistances] = distances.length || !front ? distances
    : textFor(visible, ["text"], 100).filter((label) => DISTANCE_LABEL.test(label));
  const [bio, ...otherBios] = textFor(visible, BIO, 2_000);
  return {
    ...identity,
    ...(distance && !otherDistances.length ? { distance } : {}),
    ...(bio && !otherBios.length ? { bio } : {}),
  };
}

type ProfileSection = Exclude<keyof TinderProfileView, "name" | "age">;

const SECTION_KEYS: ReadonlyMap<string, ProfileSection> = new Map([
  ["looking for", "lookingFor"],
  ["about me", "aboutMe"],
  ["essentials", "essentials"],
  ["lifestyle", "lifestyle"],
  ["basics", "basics"],
  ["interests", "interests"],
  ["my interests", "interests"],
  ["passions", "interests"],
] as const);
const SECTION_TITLES = ["title", "infoViewTitle", "expandableViewTitle", "multiSelectionTitle", "passion_title", "passionsHeaderText"];
const INTEREST_LABELS = ["label", "text", "passion_value", "interest_label", "chip_text"];
const ROW_SECTIONS = ["essentials", "lifestyle", "basics"] as const;
const SECTION_COUNT = new Set(SECTION_KEYS.values()).size;
const MAX_PROFILE_SCROLLS = 12;
const PROFILE_SCROLL_TIME_MS = 40_000;
const PROFILE_IMAGE_TIME_MS = 70_000;
const PROFILE_IMAGE_BYTES = 16 * 1024 * 1024;

type ProfileField = { label: string | null; value: string };

/** The details that Android exposes for one open profile. Null fields were unavailable. */
export type TinderProfileView = {
  name: string | null;
  age: number | null;
  lookingFor: string | null;
  aboutMe: string | null;
  essentials: ProfileField[] | null;
  lifestyle: ProfileField[] | null;
  basics: ProfileField[] | null;
  interests: string[] | null;
};

type ProfileFrame = {
  profile: TinderProfileView;
  scroll: UiNode["bounds"] | null;
  position: string;
  complete: Set<ProfileSection>;
  carousel?: ProfileCarousel;
};

type ProfileScroll = (bounds: UiNode["bounds"], direction: "forward" | "backward") => Promise<unknown>;
type TapPoint = [x: number, y: number];
type ProfileCarousel = {
  page: number;
  total: number;
  bounds: UiNode["bounds"];
  atTop: boolean;
  previous?: TapPoint;
  next?: TapPoint;
};

function childUnder(node: UiNode, root: UiNode): UiNode | undefined {
  for (let child = node; child.parent; child = child.parent) {
    if (child.parent === root) return child;
  }
}

function onScreen(node: UiNode, frame: UiNode): boolean {
  const [left, top, right, bottom] = node.bounds;
  const [frameLeft, frameTop, frameRight, frameBottom] = frame.bounds;
  return node.packageName === TINDER && !node.password && !node.className.endsWith("EditText") &&
    Math.min(right, frameRight) > Math.max(left, frameLeft) &&
    Math.min(bottom, frameBottom) > Math.max(top, frameTop);
}

function detailsIn(nodes: readonly UiNode[], heading: UiNode): ProfileField[] | null {
  const rows = nodes.filter((node) => resourceId(node) === "infoItemViewContainer");
  if (rows.length) {
    const fields = rows.flatMap((row) => {
      const items = nodes.filter((node) => childUnder(node, row));
      const [value] = textFor(items, ["description"], 400);
      const [label] = textFor(items, ["title"], 400);
      return value ? [{ label: label ?? null, value }] : [];
    });
    return fields.length ? fields : null;
  }
  const fields: ProfileField[] = [];
  let label: string | null = null;
  for (const node of nodes) {
    if (node === heading) continue;
    const id = resourceId(node);
    const value = uiLabel(node, 400);
    if (!value) continue;
    if (id === "title") label = value;
    if (id === "description") {
      fields.push({ label, value });
      label = null;
    }
  }
  return fields.length ? fields : null;
}

function profileCarousel(visible: readonly UiNode[], cards: UiNode, scroll: UiNode): ProfileCarousel | undefined {
  const [pager, other] = visible.filter((node) => resourceId(node) === "pager" && childUnder(node, cards));
  if (!pager || other) return;
  const label = /^(?:photo|video)\b.*?\b(\d+)\s+of\s+(\d+)$/i.exec(pager.description.trim());
  const page = Number(label?.[1]);
  const total = Number(label?.[2]);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(page) || page < 1 || page > total) return;
  const [media, otherMedia] = visible.filter((node) => resourceId(node) === "sparks_media_view" && childUnder(node, pager));
  if (!media || otherMedia) return;
  const [left, top, right, bottom] = media.bounds;
  if (right - left < 160 || bottom - top < 200 || !onScreen(media, scroll)) return;
  const card = childUnder(pager, cards);
  const indicator = visible.find((node) => resourceId(node) === "indicator" && childUnder(node, cards) === card && onScreen(node, pager));

  function edge(fraction: number): TapPoint | undefined {
    const x = Math.round(left + fraction * (right - left));
    for (const height of [0.5, 0.4, 0.6]) {
      const y = Math.round(top + height * (bottom - top));
      const obstructed = visible.some((node) => {
        const [l, t, r, b] = node.bounds;
        return node.clickable && node !== pager && !childUnder(pager, node) && l <= x && x < r && t <= y && y < b;
      });
      if (!obstructed) return [x, y];
    }
  }

  return {
    page, total, bounds: media.bounds, atTop: Boolean(indicator && top === scroll.bounds[1]),
    ...(page > 1 ? { previous: edge(0.1) } : {}),
    ...(page < total ? { next: edge(0.9) } : {}),
  };
}

function profileFrame(nodes: readonly UiNode[], includeCarousel = false): ProfileFrame | null {
  const [detail, other] = nodes.filter((node) => node.packageName === TINDER &&
    resourceId(node) === "user_rec_sparks_profile" && area(node) > 0);
  if (!detail || other) return null;
  const visible = nodes.filter((node) => childUnder(node, detail) && onScreen(node, detail));
  const header = visible.find((node) => resourceId(node) === "profile_header");
  const identity = header && profileIdentity(visible.filter((node) => childUnder(node, header)), true);

  const view: TinderProfileView = {
    name: identity?.name ?? null, age: identity?.age ?? null, lookingFor: null, aboutMe: null,
    essentials: null, lifestyle: null, basics: null, interests: null,
  };
  const frame: ProfileFrame = { profile: view, scroll: null, position: "", complete: new Set() };
  const scroll = visible.find((node) => resourceId(node) === "sparksProfileDetailScrollView");
  const cards = scroll && visible.find((node) => resourceId(node) === "cards" && childUnder(node, scroll));
  if (!scroll || !cards) return frame;
  if (includeCarousel) frame.carousel = profileCarousel(visible, cards, scroll);

  const sections = new Map<UiNode, UiNode[]>();
  for (const node of visible) {
    const section = childUnder(node, cards);
    if (!section || !onScreen(node, scroll)) continue;
    const group = sections.get(section);
    if (group) group.push(node);
    else sections.set(section, [node]);
  }
  for (const [section, group] of sections) {
    const heading = group.find((node) => SECTION_TITLES.includes(resourceId(node)) &&
      SECTION_KEYS.has(uiLabel(node, 80).toLowerCase()));
    if (!heading) continue;
    const key = SECTION_KEYS.get(uiLabel(heading, 80).toLowerCase());
    if (!key) continue;
    if (key === "lookingFor" || key === "aboutMe") {
      view[key] = textFor(group, ["description", ...BIO], 2_000).join("\n") || null;
    } else if (key === "interests") {
      const chips = group.find((node) => resourceId(node) === "chipGroup");
      const interests = chips ? textFor(group.filter((node) => childUnder(node, chips)), ["title", ...INTEREST_LABELS], 120)
        : textFor(group.filter((node) => node !== heading), INTEREST_LABELS, 120);
      view.interests = interests.length ? interests : null;
    } else {
      view[key] = detailsIn(group, heading);
    }
    if (view[key] !== null && section.bounds[3] < scroll.bounds[3]) frame.complete.add(key);
  }
  const [left, top, right, bottom] = scroll.bounds;
  if (scroll.scrollable && right - left >= 100 && bottom - top >= 200) {
    frame.scroll = scroll.bounds;
    frame.position = JSON.stringify([...sections.values()].flat().map(({ id, bounds, text, description }) => [id, bounds, text, description]));
  }
  return frame;
}

function mergeProfile(view: TinderProfileView, frame: ProfileFrame, complete: Set<ProfileSection>): void {
  const next = frame.profile;
  view.name ??= next.name;
  view.age ??= next.age;
  for (const key of ["lookingFor", "aboutMe"] as const) {
    if (frame.complete.has(key)) view[key] = next[key];
    else view[key] ??= next[key];
  }
  for (const key of ROW_SECTIONS) {
    if (complete.has(key) || !next[key]) continue;
    const rows = frame.complete.has(key) ? next[key] : [...(view[key] ?? []), ...next[key]];
    const unique = [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
    view[key] = unique.filter(({ label, value }) => label !== null ||
      !unique.some((row) => row.label !== null && row.value === value));
  }
  if (!complete.has("interests") && next.interests) {
    view.interests = frame.complete.has("interests") ? next.interests : [...new Set([...(view.interests ?? []), ...next.interests])];
  }
  for (const key of frame.complete) complete.add(key);
}

export async function readTinderProfile(
  read: () => Promise<readonly UiNode[]>,
  scroll: ProfileScroll,
): Promise<TinderProfileView | null> {
  const deadline = Date.now() + PROFILE_SCROLL_TIME_MS;
  let remaining = MAX_PROFILE_SCROLLS;
  let frame = profileFrame(await read());
  if (!frame) return null;
  const view = { ...frame.profile };
  if (!view.name) return view;
  const complete = new Set(frame.complete);
  const directions = view.lookingFor || view.aboutMe ? ["forward", "backward"] as const : ["backward", "forward"] as const;
  for (const direction of directions) {
    while (frame.scroll && remaining > 0 && Date.now() < deadline &&
      (complete.size < SECTION_COUNT || view.age === null)) {
      remaining--;
      await scroll(frame.scroll, direction);
      const next = profileFrame(await read());
      if (!next || next.profile.name && next.profile.name !== view.name ||
        next.profile.age !== null && view.age !== null && next.profile.age !== view.age) {
        throw new Error("The open Tinder profile changed while reading its details.");
      }
      const moved = next.position !== frame.position;
      mergeProfile(view, next, complete);
      frame = next;
      if (!moved) break;
    }
  }
  return view;
}

export async function readTinderProfileImages(
  read: () => Promise<readonly UiNode[]>,
  scroll: ProfileScroll,
  tap: (point: TapPoint) => Promise<unknown>,
  screenshot: () => Promise<Buffer>,
) {
  const deadline = Date.now() + PROFILE_IMAGE_TIME_MS;
  const first = profileFrame(await read(), true);
  const photos = new Map<number, Buffer>();
  if (!first?.profile.name) return { identity: null, photos, total: null };
  const identity = { name: first.profile.name, age: first.profile.age };
  const refresh = async () => {
    const frame = profileFrame(await read(), true);
    if (frame?.profile.name !== identity.name || frame.profile.age !== identity.age) {
      throw new Error("The open Tinder profile changed while viewing its photos.");
    }
    return frame;
  };

  let frame = first;
  let atTop = !frame.scroll || frame.carousel?.atTop;
  for (let n = 0; !atTop && frame.scroll && n < MAX_PROFILE_SCROLLS && Date.now() < deadline; n++) {
    await scroll(frame.scroll, "backward");
    const next = await refresh();
    atTop = !next.scroll || next.carousel?.atTop || frame.position === next.position;
    frame = next;
  }
  const total = frame.carousel?.total ?? null;
  const result = { identity, photos, total };
  if (!atTop || total === null) return result;

  let bytes = 0;
  for (const direction of [-1, 1]) {
    while (frame.carousel && photos.size < total && Date.now() < deadline) {
      const carousel = frame.carousel;
      if (!photos.has(carousel.page)) {
        const photo = cropAndroidScreenshot(await screenshot(), carousel.bounds);
        frame = await refresh();
        if (frame.carousel?.page !== carousel.page || frame.carousel.total !== total ||
            !frame.carousel.bounds.every((coordinate, index) => coordinate === carousel.bounds[index])) return result;
        if (bytes + photo.length > PROFILE_IMAGE_BYTES) return result;
        photos.set(carousel.page, photo);
        bytes += photo.length;
      }
      if (photos.size === total) break;
      const point = direction === -1 ? frame.carousel.previous : frame.carousel.next;
      if (!point) break;
      await tap(point);
      frame = await refresh();
      if (frame.carousel?.page !== carousel.page + direction || frame.carousel.total !== total) return result;
    }
  }
  return result;
}

export function saveTinderProfile(workspace: string, profile: TinderProfile, capturedAt: string, swipe?: TinderProfileSwipe): string {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const file = join(workspace, FILE);
  const previous = lstatSync(file, { throwIfNoEntry: false });
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error("Invalid profile file");
  const fd = openSync(file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid profile file");
    writeFileSync(fd, `${JSON.stringify({ capturedAt, swipe, ...profile })}\n`);
  } finally {
    closeSync(fd);
  }
  return FILE;
}
