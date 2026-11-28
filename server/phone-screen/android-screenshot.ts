import { crc32, deflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_IMAGE_EDGE = 640;

function chunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4, "ascii");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function cropAndroidScreenshot(raw: Buffer, [left, top, right, bottom]: readonly [number, number, number, number], maxEdge = MAX_IMAGE_EDGE): Buffer {
  if (raw.length < 12) throw new Error("Android returned an invalid screenshot");
  const width = raw.readUInt32LE(0);
  const height = raw.readUInt32LE(4);
  const format = raw.readUInt32LE(8);
  const bytesPerPixel = format === 3 ? 3 : format === 1 || format === 2 ? 4 : 0;
  const headerLength = raw.length - width * height * bytesPerPixel;
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  if (!bytesPerPixel || (headerLength !== 12 && headerLength !== 16) ||
      left < 0 || top < 0 || cropWidth <= 0 || cropHeight <= 0 || right > width || bottom > height) {
    throw new Error("Android returned a screenshot that cannot be cropped to the profile photo");
  }

  const scale = Math.min(1, maxEdge / Math.max(cropWidth, cropHeight));
  const outputWidth = Math.max(1, Math.round(cropWidth * scale));
  const outputHeight = Math.max(1, Math.round(cropHeight * scale));
  const stride = outputWidth * 3 + 1;
  const rows = Buffer.alloc(outputHeight * stride);
  for (let y = 0; y < outputHeight; y++) {
    const sourceY = top + Math.floor(y * cropHeight / outputHeight);
    for (let x = 0; x < outputWidth; x++) {
      const sourceX = left + Math.floor(x * cropWidth / outputWidth);
      const source = headerLength + (sourceY * width + sourceX) * bytesPerPixel;
      const pixel = y * stride + 1 + x * 3;
      rows[pixel] = raw[source]!;
      rows[pixel + 1] = raw[source + 1]!;
      rows[pixel + 2] = raw[source + 2]!;
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(outputWidth);
  header.writeUInt32BE(outputHeight, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
