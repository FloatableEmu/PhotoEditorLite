import { describe, expect, it } from "vitest";
import {
  createPixelPatch,
  decodePixels,
  encodePixels,
  extractPixelRect,
  findChangedRect,
  measureEncodedBytes,
  swapPixelPatch,
  type PixelPatchTarget,
} from "../../src/document/pixel-patch";
import type { Rect } from "../../src/document/geometry";

/** A width x height RGBA image filled with one colour. */
function createSolidImage(width: number, height: number, rgba: readonly number[]): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let pixelIndex = 0; pixelIndex < width * height; pixelIndex += 1) {
    pixels.set(rgba, pixelIndex * 4);
  }
  return pixels;
}

/** Sets one pixel of an RGBA image. */
function setPixel(pixels: Uint8Array, width: number, pixelX: number, pixelY: number, rgba: readonly number[]): void {
  pixels.set(rgba, (pixelY * width + pixelX) * 4);
}

/** In-memory stand-in for the renderer's textures. */
function createMemoryTarget(sources: Map<string, { width: number; pixels: Uint8Array }>): PixelPatchTarget {
  return {
    readPixelRect: (sourceId: string, rect: Rect) => {
      const source = sources.get(sourceId);
      return source ? extractPixelRect(source.pixels, source.width, rect) : null;
    },
    writePixelRect: (sourceId: string, rect: Rect, rgbaBytes: Uint8Array) => {
      const source = sources.get(sourceId)!;
      for (let rowIndex = 0; rowIndex < rect.height; rowIndex += 1) {
        const rowBytes = rgbaBytes.subarray(rowIndex * rect.width * 4, (rowIndex + 1) * rect.width * 4);
        source.pixels.set(rowBytes, ((rect.y + rowIndex) * source.width + rect.x) * 4);
      }
    },
  };
}

describe("findChangedRect", () => {
  it("returns null when nothing changed", () => {
    const image = createSolidImage(8, 6, [1, 2, 3, 4]);
    expect(findChangedRect(image, image.slice(), 8, 6)).toBeNull();
  });

  it("returns the tight box around every changed pixel", () => {
    const before = createSolidImage(8, 6, [0, 0, 0, 0]);
    const after = before.slice();
    setPixel(after, 8, 2, 1, [255, 0, 0, 255]);
    setPixel(after, 8, 5, 4, [0, 0, 0, 1]);
    expect(findChangedRect(before, after, 8, 6)).toEqual({ x: 2, y: 1, width: 4, height: 4 });
  });
});

describe("pixel encoding", () => {
  it("compresses flat areas into runs and decodes them exactly", () => {
    const pixels = createSolidImage(100, 100, [0, 0, 0, 0]);
    setPixel(pixels, 100, 50, 50, [10, 20, 30, 40]);
    const encoded = encodePixels(pixels.slice());
    expect(encoded.kind).toBe("runs");
    expect(measureEncodedBytes(encoded)).toBeLessThan(pixels.length / 100);
    expect(decodePixels(encoded)).toEqual(pixels);
  });

  it("keeps noisy pixels raw so a patch is never larger than the rectangle", () => {
    const pixels = new Uint8Array(64 * 4).map((_, byteIndex) => (byteIndex * 37) % 251);
    const encoded = encodePixels(pixels.slice());
    expect(encoded.kind).toBe("raw");
    expect(measureEncodedBytes(encoded)).toBe(pixels.length);
    expect(decodePixels(encoded)).toEqual(pixels);
  });
});

describe("swapPixelPatch", () => {
  it("swaps the before and after versions both ways", () => {
    const width = 6;
    const before = createSolidImage(width, 4, [0, 0, 0, 0]);
    const after = before.slice();
    setPixel(after, width, 1, 1, [255, 0, 0, 255]);
    setPixel(after, width, 2, 2, [0, 255, 0, 128]);
    const changedRect = findChangedRect(before, after, width, 4)!;
    const sources = new Map([["source-1", { width, pixels: after.slice() }]]);
    const target = createMemoryTarget(sources);
    const patch = createPixelPatch("source-1", changedRect, extractPixelRect(before, width, changedRect));

    swapPixelPatch(patch, target);
    expect(sources.get("source-1")!.pixels).toEqual(before);
    swapPixelPatch(patch, target);
    expect(sources.get("source-1")!.pixels).toEqual(after);
  });

  it("does nothing when the source is gone", () => {
    const patch = createPixelPatch("missing", { x: 0, y: 0, width: 1, height: 1 }, new Uint8Array(4));
    const target = createMemoryTarget(new Map());
    expect(() => swapPixelPatch(patch, target)).not.toThrow();
  });
});
