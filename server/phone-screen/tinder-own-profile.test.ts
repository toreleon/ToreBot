import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import { parseUiNodes } from "../drivers/phone-proxy.ts";
import { manageTinderProfile } from "./tinder-own-profile.ts";

const node = (attributes: string, children = "", pkg = "com.tinder") =>
  `<node package="${pkg}" bounds="[0,0][1080,1950]" ${attributes}>${children}</node>`;
const text = (value: string) => node(`class="android.widget.TextView" text="${value}"`);
const control = (label: string) => node(`clickable="true" content-desc="${label}"`);
const screen = (children: string) => parseUiNodes(`<hierarchy>${children}</hierarchy>`, true);

describe("the Tinder profile photo reader", () => {
  it("captures images only on the signed-in person's preview", async () => {
    const screens = [
      screen(node('class="android.widget.ScrollView"', text("Add bio") + control("Close icon") +
        control("Done") + text("7/500") + node('class="android.widget.EditText" text="Old bio"'))),
      screen(node('resource-id="com.tinder:id/profile_tab_content"', control("Preview"))),
      screen(text("Member Profile") + control("Back") +
        node('class="androidx.cardview.widget.CardView" content-desc="Photo of another member, 1 of 2"',
          node('resource-id="com.tinder:id/recs_card_carousel"', control("Next Media")) +
          '<node package="com.tinder" resource-id="com.tinder:id/tappy_rec_card_bottom_gradient_view" bounds="[0,1500][1080,1950]"></node>')),
    ];
    let page = 0;
    const screenshot = vi.fn(async () => Buffer.alloc(0));
    const result = await manageTinderProfile({ action: "read", include_images: true }, {
      read: async () => screens[page]!,
      tap: async () => { page++; },
      screenshot,
      openTinder: vi.fn(),
      selectBio: vi.fn(),
      pasteBio: vi.fn(),
      withPhoto: vi.fn(),
    });

    expect(result.data).toMatchObject({ bio: "Old bio", photos: { pages: [] } });
    expect(screenshot).not.toHaveBeenCalled();
  });
});

describe("the Tinder profile photo crop", () => {
  it("copies the selected preview pixels at their original resolution", async () => {
    const preview = screen(text("Preview Profile") + control("Back") +
      node('class="androidx.cardview.widget.CardView" content-desc="Photo of profile owner, 1 of 5"',
        '<node package="com.tinder" resource-id="com.tinder:id/recs_card_carousel" bounds="[25,300][1025,1800]"/>' +
        '<node package="com.tinder" resource-id="com.tinder:id/tappy_rec_card_bottom_gradient_view" bounds="[25,1750][1025,1800]"/>'));
    const summary = screen(node('resource-id="com.tinder:id/profile_tab_content"', control("Preview")));
    const width = 1080, height = 2000, cropWidth = 800, cropHeight = 1120;
    const raw = Buffer.alloc(16 + width * height * 4);
    raw.writeUInt32LE(width, 0);
    raw.writeUInt32LE(height, 4);
    raw.writeUInt32LE(1, 8);
    const expected = Buffer.alloc(cropHeight * (1 + cropWidth * 3));
    for (let y = 0; y < cropHeight; y++) {
      for (let x = 0; x < cropWidth; x++) {
        const source = 16 + ((y + 490) * width + x + 125) * 4;
        const output = y * (1 + cropWidth * 3) + 1 + x * 3;
        raw[source] = expected[output] = (y + 73) % 256;
        raw[source + 1] = expected[output + 1] = (x + 61) % 256;
        raw[source + 2] = expected[output + 2] = (y + x + 17) % 256;
      }
    }
    let current = preview;
    const withPhoto = vi.fn();
    const result = await manageTinderProfile({ action: "crop_photo", photo_page: 1, crop: [0.1, 0.1, 0.9, 0.9] }, {
      read: async () => current,
      tap: async () => { current = summary; },
      screenshot: async () => raw,
      openTinder: vi.fn(),
      selectBio: vi.fn(),
      pasteBio: vi.fn(),
      withPhoto,
    });

    expect(result.data).toEqual({ edit: "crop", photoPage: 1, crop: [0.1, 0.1, 0.9, 0.9] });
    const png = result.image!;
    expect(png.readUInt32BE(16)).toBe(cropWidth);
    expect(png.readUInt32BE(20)).toBe(cropHeight);
    const length = png.readUInt32BE(33);
    expect(inflateSync(png.subarray(41, 41 + length)).equals(expected)).toBe(true);
    expect(withPhoto).not.toHaveBeenCalled();
  });
});

describe("the Tinder profile photo upload", () => {
  it.each([1, 2])("only confirms the Android picker with a single selection (%d selected)", async (selected) => {
    const picker = "com.google.android.photopicker";
    const pick = (attributes: string, children = "") => node(attributes, children, picker);
    const pickerText = (value: string) => pick(`class="android.widget.TextView" text="${value}"`);
    const photo = pick('clickable="true" content-desc="Photo taken on Nov 26, 2026"');
    const grid = (filled: number) => screen(node('class="android.widget.ScrollView"', text("My Photos") + control("Back") +
      control("Delete photo").repeat(filled) + node('class="android.widget.Button" clickable="true" content-desc="Add photo"').repeat(9 - filled)));
    const screens = [
      grid(4),
      screen(text("Add media") + control("Upload from library")),
      screen(pickerText("Photos") + pick('clickable="true"', pickerText("Albums"))),
      screen(pick('clickable="true"', pickerText("Camera"))),
      screen(pickerText("Camera") + photo),
      screen(pickerText("Camera") + photo + pick(`text="${selected}" content-desc="${selected} photos or videos selected"`) +
        pick('clickable="true"', pickerText("Done"))),
      screen(text("Edit photos") + node('clickable="true"', text("Done")) + control("Add caption")),
      grid(5),
    ];
    let page = 0;
    let staged = false;
    const verify = vi.fn(async () => { expect(staged).toBe(true); });
    const markSubmitted = vi.fn();
    const upload = manageTinderProfile({ action: "add_photo" }, {
      read: async () => screens[page]!,
      tap: async () => { expect(staged).toBe(true); page++; },
      screenshot: vi.fn(),
      openTinder: vi.fn(),
      selectBio: vi.fn(),
      pasteBio: vi.fn(),
      withPhoto: async (_index, save) => {
        staged = true;
        try {
          return await save({ album: "Camera", verify, markSubmitted });
        } finally {
          staged = false;
        }
      },
    });

    if (selected === 1) {
      await expect(upload).resolves.toEqual({ data: { added: true, photoCount: 5 } });
      expect(page).toBe(7);
      expect(verify).toHaveBeenCalledTimes(2);
    } else {
      await expect(upload).rejects.toThrow("Android did not confirm a single photo selection");
      expect(page).toBe(5);
      expect(verify).toHaveBeenCalledTimes(1);
    }
    expect(markSubmitted).toHaveBeenCalledOnce();
    expect(staged).toBe(false);
  });
});
