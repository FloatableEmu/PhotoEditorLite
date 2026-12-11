import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { computeCrc32, encodePngRgba8, paethPredictor } from "../../src/io/png-encoder";

/**
 * Independent minimal PNG decoder for RGBA8 non-interlaced files, used to
 * verify the encoder without trusting it.
 */
function decodeRgbaPng(fileBytes: Uint8Array): { width: number; height: number; pixels: Uint8Array } {
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  let readOffset = 8;
  let width = 0;
  let height = 0;
  const dataParts: Uint8Array[] = [];
  while (readOffset < fileBytes.length) {
    const chunkLength = view.getUint32(readOffset);
    const chunkType = String.fromCharCode(...fileBytes.subarray(readOffset + 4, readOffset + 8));
    const chunkData = fileBytes.subarray(readOffset + 8, readOffset + 8 + chunkLength);
    const storedCrc = view.getUint32(readOffset + 8 + chunkLength);
    expect(storedCrc).toBe(computeCrc32(fileBytes.subarray(readOffset + 4, readOffset + 8 + chunkLength)));
    if (chunkType === "IHDR") {
      width = view.getUint32(readOffset + 8);
      height = view.getUint32(readOffset + 12);
      expect([...chunkData.subarray(8, 13)]).toEqual([8, 6, 0, 0, 0]);
    } else if (chunkType === "IDAT") {
      dataParts.push(chunkData);
    }
    readOffset += 12 + chunkLength;
  }
  const filtered = inflateSync(Buffer.concat(dataParts));
  const rowLength = width * 4;
  const pixels = new Uint8Array(width * height * 4);
  for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
    const filterType = filtered[rowIndex * (rowLength + 1)]!;
    for (let byteIndex = 0; byteIndex < rowLength; byteIndex += 1) {
      const raw = filtered[rowIndex * (rowLength + 1) + 1 + byteIndex]!;
      const left = byteIndex >= 4 ? pixels[rowIndex * rowLength + byteIndex - 4]! : 0;
      const above = rowIndex > 0 ? pixels[(rowIndex - 1) * rowLength + byteIndex]! : 0;
      const aboveLeft = rowIndex > 0 && byteIndex >= 4 ? pixels[(rowIndex - 1) * rowLength + byteIndex - 4]! : 0;
      const predictors = [0, left, above, (left + above) >> 1, paethPredictor(left, above, aboveLeft)];
      pixels[rowIndex * rowLength + byteIndex] = (raw + predictors[filterType]!) & 0xff;
    }
  }
  return { width, height, pixels };
}

describe("PNG encoder", () => {
  it("matches the reference CRC32 value", () => {
    expect(computeCrc32(new TextEncoder().encode("IEND"))).toBe(0xae426082);
  });

  it("round-trips arbitrary RGBA bytes exactly, including low-alpha colour", async () => {
    const width = 137;
    const height = 71;
    const pixels = new Uint8Array(width * height * 4);
    let seed = 12345;
    for (let index = 0; index < pixels.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      pixels[index] = seed >> 16;
    }
    const decoded = decodeRgbaPng(await encodePngRgba8(width, height, pixels));
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(Buffer.from(decoded.pixels).equals(Buffer.from(pixels))).toBe(true);
  });

  it("rejects a buffer of the wrong size", async () => {
    await expect(encodePngRgba8(2, 2, new Uint8Array(15))).rejects.toThrow();
  });
});
