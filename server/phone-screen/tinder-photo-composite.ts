import { PNG } from "pngjs";

type Point = readonly [number, number];
type Edge = { x: number; y: number; dx: number; dy: number; lengthSquared: number };
type Raster = { width: number; height: number; data: Buffer };

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_PIXELS = 8 * 1024 * 1024;

export function protectedPhotoRegion(value: unknown): Point[] {
  if (!Array.isArray(value) || value.length < 3 || value.length > 24 || value.some((point) =>
    !Array.isArray(point) || point.length !== 2 || point.some((coordinate) =>
      typeof coordinate !== "number" || !Number.isFinite(coordinate) || coordinate < 0 || coordinate > 1))) {
    throw new Error("Outline the original subject with 3 to 24 [x, y] fractions from 0 to 1.");
  }
  const points = value as Point[];
  const area = points.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = points[(index + 1) % points.length]!;
    return sum + x * nextY - y * nextX;
  }, 0);
  if (Math.abs(area) < Number.EPSILON) throw new Error("The protected outline must enclose part of the photo.");
  return points;
}

function decodePhoto(bytes: Buffer, name: string): Raster {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error(`Use a PNG for the ${name}.`);
  }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width * height > MAX_PIXELS) throw new Error(`Use a smaller PNG for the ${name}.`);
  try {
    return PNG.sync.read(bytes);
  } catch {
    throw new Error(`The ${name} could not be decoded.`);
  }
}

function edgesFor(points: readonly Point[], width: number, height: number): Edge[] {
  return points.flatMap(([left, top], index) => {
    const [right, bottom] = points[(index + 1) % points.length]!;
    const dx = (right - left) * width, dy = (bottom - top) * height;
    const lengthSquared = dx * dx + dy * dy;
    return lengthSquared ? [{ x: left * width, y: top * height, dx, dy, lengthSquared }] : [];
  });
}

function outsideDistanceSquared(x: number, y: number, edges: readonly Edge[]): number {
  let inside = false;
  let distance = Infinity;
  for (const edge of edges) {
    const relX = x - edge.x, relY = y - edge.y;
    if ((relY > 0) !== (relY > edge.dy) && relX < edge.dx * relY / edge.dy) inside = !inside;
    const along = Math.max(0, Math.min(1, (relX * edge.dx + relY * edge.dy) / edge.lengthSquared));
    distance = Math.min(distance, (relX - along * edge.dx) ** 2 + (relY - along * edge.dy) ** 2);
  }
  return inside ? 0 : distance;
}

export function compositeTinderPhoto(source: Buffer, generatedBackground: Buffer, points: readonly Point[]) {
  const original = decodePhoto(source, "original photo");
  const background = decodePhoto(generatedBackground, "generated background");
  for (let alpha = 3; alpha < background.data.length; alpha += 4) {
    if (background.data[alpha] !== 255) throw new Error("Use an opaque generated background.");
  }
  const { width, height } = original;
  const edges = edgesFor(points, width, height);
  const size = Math.min(width, height);
  const padding = size * 0.025, feather = Math.max(1, size * 0.05);
  const paddingSquared = padding * padding;
  const scale = Math.max(width / background.width, height / background.height);
  const offsetX = (width - background.width * scale) / 2;
  const offsetY = (height - background.height * scale) / 2;
  const output = new PNG({ width, height });
  const { data } = output;
  original.data.copy(data);
  let protectedPixels = 0;
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    const sourceY = Math.max(0, Math.min(background.height - 1, (y + 0.5 - offsetY) / scale - 0.5));
    const top = Math.floor(sourceY), bottom = Math.min(background.height - 1, top + 1);
    const fractionY = sourceY - top;
    for (let x = 0; x < width; x++) {
      const distance = outsideDistanceSquared(x + 0.5, y + 0.5, edges);
      if (distance <= paddingSquared) {
        protectedPixels++;
        continue;
      }
      const fade = Math.min(1, (Math.sqrt(distance) - padding) / feather);
      const weight = fade * fade * (3 - 2 * fade);
      const sourceX = Math.max(0, Math.min(background.width - 1, (x + 0.5 - offsetX) / scale - 0.5));
      const left = Math.floor(sourceX), right = Math.min(background.width - 1, left + 1);
      const fractionX = sourceX - left;
      const topLeft = (top * background.width + left) * 4, topRight = (top * background.width + right) * 4;
      const bottomLeft = (bottom * background.width + left) * 4, bottomRight = (bottom * background.width + right) * 4;
      const offset = (y * width + x) * 4;
      let changed = false;
      for (let channel = 0; channel < 3; channel++) {
        const upper = background.data[topLeft + channel]! * (1 - fractionX) + background.data[topRight + channel]! * fractionX;
        const lower = background.data[bottomLeft + channel]! * (1 - fractionX) + background.data[bottomRight + channel]! * fractionX;
        const sample = upper * (1 - fractionY) + lower * fractionY;
        const previous = original.data[offset + channel]!;
        const mixed = Math.round(previous + (sample - previous) * weight);
        data[offset + channel] = mixed;
        changed ||= mixed !== previous;
      }
      if (changed) changedPixels++;
    }
  }

  if (!protectedPixels || !changedPixels) throw new Error("The edit needs both a protected subject and a visible background change.");
  const png = PNG.sync.write(output, { colorType: 2 });
  return { png, width, height, protectedPixels, changedPixels };
}
