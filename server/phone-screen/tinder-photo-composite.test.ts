import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";

import { compositeTinderPhoto, protectedPhotoRegion } from "./tinder-photo-composite.ts";

function raster(width: number, height: number, color: (x: number, y: number) => [number, number, number]) {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) image.data.set([...color(x, y), 255], (y * width + x) * 4);
  }
  return image;
}

describe("generated Tinder photo composites", () => {
  it("preserves the protected original pixels and blends only outside them", () => {
    const source = raster(120, 144, (x, y) => [70 + (x % 65), 48 + (y % 72), (x + y) % 96]);
    const background = raster(192, 160, () => [21, 137, 194]);
    const region = protectedPhotoRegion([[0.3, 0.25], [0.7, 0.25], [0.7, 0.85], [0.3, 0.85]]);
    const result = compositeTinderPhoto(PNG.sync.write(source), PNG.sync.write(background), region);
    const photo = PNG.sync.read(result.png);
    expect([result.width, result.height, photo.width, photo.height]).toEqual([120, 144, 120, 144]);
    for (let y = 36; y < 122; y++) {
      const start = (y * 120 + 36) * 4, end = (y * 120 + 84) * 4;
      expect(photo.data.subarray(start, end)).toEqual(source.data.subarray(start, end));
    }
    expect([...photo.data.subarray(0, 4)]).toEqual([21, 137, 194, 255]);
    const edge = (80 * 120 + 30) * 4;
    expect(photo.data[edge]).toBeGreaterThan(21);
    expect(photo.data[edge]).toBeLessThan(source.data[edge]!);
    expect(result.protectedPixels).toBeGreaterThan(48 * 86);
    expect(result.changedPixels).toBeGreaterThan(0);
  });

  it("requires a real background change and a valid subject outline", () => {
    const source = PNG.sync.write(raster(80, 80, () => [80, 50, 30]));
    const background = PNG.sync.write(raster(80, 80, () => [10, 150, 170]));
    expect(() => protectedPhotoRegion([[0, 0], [0.5, 0.5], [1, 1]])).toThrow("must enclose");
    const entireImage = protectedPhotoRegion([[0, 0], [1, 0], [1, 1], [0, 1]]);
    expect(() => compositeTinderPhoto(source, background, entireImage)).toThrow("visible background change");
  });
});
