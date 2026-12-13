/**
 * Changed-area undo for pixel edits. Instead of keeping a full copy of a
 * layer for every fill or stroke, an edit keeps only the rectangle it
 * changed, run-length compressed, and the layer's texture is edited in place.
 *
 * A patch always holds "the other version" of its rectangle: right after an
 * edit it holds the pixels from before the edit. Undo and redo both swap the
 * patch with the texture, so the same patch serves both directions.
 *
 * Pure functions over straight-alpha RGBA8 buffers, so they can be unit
 * tested without a GPU. The GPU side is reached through PixelPatchTarget.
 */
import type { Rect } from "./geometry";
import type { PixelSourceId } from "./document-model";

/** Pixels of one rectangle, either as-is or as runs of identical pixels. */
export type EncodedPixels =
  | { readonly kind: "raw"; readonly bytes: Uint8Array }
  | {
      readonly kind: "runs";
      readonly pixelCount: number;
      /** How many times each run's pixel repeats. */
      readonly runLengths: Uint32Array;
      /** Each run's RGBA pixel packed into 32 bits (platform byte order, only ever decoded on the same machine). */
      readonly runPixels: Uint32Array;
    };

/** The saved other version of one rectangle of one pixel source. */
export interface PixelPatch {
  readonly sourceId: PixelSourceId;
  /** Integer rectangle in source pixels. */
  readonly rect: Rect;
  /** Replaced on every swap with the pixels the swap took out of the texture. */
  encodedPixels: EncodedPixels;
}

/** Where patches are swapped in: the renderer's textures. */
export interface PixelPatchTarget {
  /**
   * @returns The rectangle's straight-alpha RGBA bytes, rows top to bottom, or null when the source no longer exists.
   */
  readPixelRect(sourceId: PixelSourceId, rect: Rect): Uint8Array | null;
  /** Overwrites the rectangle with rect.width * rect.height * 4 bytes. */
  writePixelRect(sourceId: PixelSourceId, rect: Rect, rgbaBytes: Uint8Array): void;
}

/**
 * Finds the smallest rectangle that holds every pixel that differs between
 * two images of the same size.
 * @param beforePixels - Original RGBA bytes.
 * @param afterPixels - Edited RGBA bytes.
 * @param imageWidth - Width of both images in pixels.
 * @param imageHeight - Height of both images in pixels.
 * @returns The changed rectangle, or null when nothing changed.
 */
export function findChangedRect(beforePixels: Uint8Array, afterPixels: Uint8Array, imageWidth: number, imageHeight: number): Rect | null {
  const beforeWords = viewAsWords(beforePixels);
  const afterWords = viewAsWords(afterPixels);
  let left = imageWidth;
  let right = -1;
  let top = imageHeight;
  let bottom = -1;
  for (let rowIndex = 0; rowIndex < imageHeight; rowIndex += 1) {
    const rowStart = rowIndex * imageWidth;
    let firstChanged = -1;
    let lastChanged = -1;
    for (let columnIndex = 0; columnIndex < imageWidth; columnIndex += 1) {
      if (beforeWords[rowStart + columnIndex] !== afterWords[rowStart + columnIndex]) {
        if (firstChanged < 0) {
          firstChanged = columnIndex;
        }
        lastChanged = columnIndex;
      }
    }
    if (firstChanged >= 0) {
      left = Math.min(left, firstChanged);
      right = Math.max(right, lastChanged);
      top = Math.min(top, rowIndex);
      bottom = rowIndex;
    }
  }
  return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/**
 * Copies one rectangle out of an image.
 * @param pixels - Whole image, RGBA bytes.
 * @param imageWidth - Width of the image in pixels.
 * @param rect - Integer rectangle inside the image.
 * @returns rect.width * rect.height * 4 bytes, rows top to bottom.
 */
export function extractPixelRect(pixels: Uint8Array, imageWidth: number, rect: Rect): Uint8Array {
  const rowBytes = rect.width * 4;
  const extracted = new Uint8Array(rowBytes * rect.height);
  for (let rowIndex = 0; rowIndex < rect.height; rowIndex += 1) {
    const sourceStart = ((rect.y + rowIndex) * imageWidth + rect.x) * 4;
    extracted.set(pixels.subarray(sourceStart, sourceStart + rowBytes), rowIndex * rowBytes);
  }
  return extracted;
}

/**
 * Compresses RGBA bytes as runs of identical pixels when that is smaller,
 * which it is for transparency, flat fills and line art. Otherwise keeps
 * them as they are, so a patch is never larger than the raw rectangle.
 * @param rgbaBytes - Pixels to keep (not copied when stored raw: do not reuse the buffer).
 * @returns Encoded pixels.
 */
export function encodePixels(rgbaBytes: Uint8Array): EncodedPixels {
  const words = viewAsWords(rgbaBytes);
  const runCount = countRuns(words);
  // A run costs 8 bytes, a raw pixel 4: only use runs when they save memory.
  if (runCount * 8 >= rgbaBytes.length) {
    return { kind: "raw", bytes: rgbaBytes };
  }
  const runLengths = new Uint32Array(runCount);
  const runPixels = new Uint32Array(runCount);
  let runIndex = -1;
  for (let pixelIndex = 0; pixelIndex < words.length; pixelIndex += 1) {
    const pixelValue = words[pixelIndex]!;
    if (runIndex >= 0 && runPixels[runIndex] === pixelValue) {
      runLengths[runIndex]! += 1;
    } else {
      runIndex += 1;
      runPixels[runIndex] = pixelValue;
      runLengths[runIndex] = 1;
    }
  }
  return { kind: "runs", pixelCount: words.length, runLengths, runPixels };
}

/**
 * Expands encoded pixels back to RGBA bytes.
 * @param encoded - Output of encodePixels.
 * @returns RGBA bytes, rows top to bottom.
 */
export function decodePixels(encoded: EncodedPixels): Uint8Array {
  if (encoded.kind === "raw") {
    return encoded.bytes;
  }
  const words = new Uint32Array(encoded.pixelCount);
  let writeIndex = 0;
  for (let runIndex = 0; runIndex < encoded.runLengths.length; runIndex += 1) {
    const runEnd = writeIndex + encoded.runLengths[runIndex]!;
    words.fill(encoded.runPixels[runIndex]!, writeIndex, runEnd);
    writeIndex = runEnd;
  }
  return new Uint8Array(words.buffer);
}

/**
 * @param encoded - Encoded pixels.
 * @returns Bytes of memory they hold.
 */
export function measureEncodedBytes(encoded: EncodedPixels): number {
  return encoded.kind === "raw" ? encoded.bytes.byteLength : encoded.runLengths.byteLength + encoded.runPixels.byteLength;
}

/**
 * Creates the undo patch for an edit that changed one rectangle.
 * @param sourceId - Pixel source that was edited.
 * @param rect - Changed rectangle in source pixels.
 * @param pixelsBeforeEdit - The rectangle's pixels before the edit (taken over, not copied).
 * @returns The patch.
 */
export function createPixelPatch(sourceId: PixelSourceId, rect: Rect, pixelsBeforeEdit: Uint8Array): PixelPatch {
  return { sourceId, rect, encodedPixels: encodePixels(pixelsBeforeEdit) };
}

/**
 * Exchanges a patch's pixels with the texture's: the texture gets the
 * patch's version and the patch keeps the version it replaced. Used for
 * both undo and redo. Does nothing when the source is gone.
 * @param patch - Patch to swap (updated in place).
 * @param target - The textures.
 */
export function swapPixelPatch(patch: PixelPatch, target: PixelPatchTarget): void {
  const pixelsInTexture = target.readPixelRect(patch.sourceId, patch.rect);
  if (!pixelsInTexture) {
    return;
  }
  target.writePixelRect(patch.sourceId, patch.rect, decodePixels(patch.encodedPixels));
  patch.encodedPixels = encodePixels(pixelsInTexture);
}

/** Counts runs of identical consecutive values. */
function countRuns(words: Uint32Array): number {
  let runCount = words.length > 0 ? 1 : 0;
  for (let pixelIndex = 1; pixelIndex < words.length; pixelIndex += 1) {
    if (words[pixelIndex] !== words[pixelIndex - 1]) {
      runCount += 1;
    }
  }
  return runCount;
}

/** Reads RGBA bytes as one 32-bit word per pixel (copies only if the buffer is misaligned). */
function viewAsWords(rgbaBytes: Uint8Array): Uint32Array {
  const isAligned = rgbaBytes.byteOffset % 4 === 0;
  const alignedBytes = isAligned ? rgbaBytes : rgbaBytes.slice();
  return new Uint32Array(alignedBytes.buffer, alignedBytes.byteOffset, alignedBytes.byteLength / 4);
}
