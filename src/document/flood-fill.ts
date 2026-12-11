/**
 * Paint bucket maths. Pure functions over straight-alpha RGBA8 buffers so
 * they can be unit tested without a GPU.
 *
 * The fill only looks at the active layer's own pixels (never the composite)
 * and only inside the layer's visible crop window.
 */
import { mapDocumentPointToUnitSquare, type Point, type Rect } from "./geometry";
import type { ImageLayer } from "./document-model";

/** Straight (non-premultiplied) colour, each channel 0..255. */
export interface RgbaColor {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
  readonly alpha: number;
}

/** Paint bucket options, matching Photoshop's. */
export interface FillOptions {
  /** Largest per-channel difference (0..255) that still counts as the same colour. */
  readonly tolerance: number;
  /** True: only pixels connected to the clicked one. False: every matching pixel. */
  readonly contiguous: boolean;
}

/** A straight-alpha RGBA8 image held in CPU memory. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  /** width * height * 4 bytes, rows top to bottom. */
  readonly pixels: Uint8Array;
}

/** Largest tolerance value (matches everything). */
export const MAX_FILL_TOLERANCE = 255;

/**
 * Finds which source pixel of a layer lies under a document point.
 * @param layer - Layer that was clicked.
 * @param documentPoint - Click position in document pixels.
 * @returns Integer source pixel, or null when the point is outside the layer's visible (cropped) area.
 */
export function mapDocumentPointToSourcePixel(layer: ImageLayer, documentPoint: Point): Point | null {
  const unitPoint = mapDocumentPointToUnitSquare(layer.cornerQuad, documentPoint);
  if (!unitPoint) {
    return null;
  }
  const crop = layer.sourceCrop;
  const sourceX = Math.floor(crop.x + unitPoint.x * crop.width);
  const sourceY = Math.floor(crop.y + unitPoint.y * crop.height);
  const region = computeFillRegion(layer);
  const isInside =
    sourceX >= region.x && sourceY >= region.y && sourceX < region.x + region.width && sourceY < region.y + region.height;
  return isInside ? { x: sourceX, y: sourceY } : null;
}

/**
 * The part of a layer's source that the fill may touch: its crop window,
 * widened to whole pixels and clamped to the image.
 * @param layer - Layer to fill.
 * @returns Integer rectangle in source pixels.
 */
export function computeFillRegion(layer: ImageLayer): Rect {
  const crop = layer.sourceCrop;
  const left = Math.max(0, Math.floor(crop.x));
  const top = Math.max(0, Math.floor(crop.y));
  const right = Math.min(layer.sourceWidth, Math.ceil(crop.x + crop.width));
  const bottom = Math.min(layer.sourceHeight, Math.ceil(crop.y + crop.height));
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * Marks the pixels a paint bucket click would fill.
 * Fully transparent pixels all count as the same colour, whatever RGB they hold.
 * @param image - Layer pixels.
 * @param region - Integer rectangle the fill is limited to.
 * @param seed - Clicked pixel (must lie inside region).
 * @param options - Tolerance and contiguous mode.
 * @returns One byte per image pixel: 1 = fill, 0 = keep.
 */
export function computeFillMask(image: RgbaImage, region: Rect, seed: Point, options: FillOptions): Uint8Array {
  const mask = new Uint8Array(image.width * image.height);
  const seedIndex = seed.y * image.width + seed.x;
  const targetColor = readPixel(image.pixels, seedIndex);
  const isMatch = (pixelIndex: number): boolean => pixelMatchesColor(image.pixels, pixelIndex, targetColor, options.tolerance);
  if (options.contiguous) {
    fillContiguousRuns(image.width, region, seed, mask, isMatch);
  } else {
    for (let rowIndex = region.y; rowIndex < region.y + region.height; rowIndex += 1) {
      for (let columnIndex = region.x; columnIndex < region.x + region.width; columnIndex += 1) {
        const pixelIndex = rowIndex * image.width + columnIndex;
        if (isMatch(pixelIndex)) {
          mask[pixelIndex] = 1;
        }
      }
    }
  }
  return mask;
}

/**
 * Scanline flood fill: walks horizontal runs and queues the rows above and
 * below, so the work list stays small even for huge areas.
 */
function fillContiguousRuns(
  imageWidth: number,
  region: Rect,
  seed: Point,
  mask: Uint8Array,
  isMatch: (pixelIndex: number) => boolean,
): void {
  const regionRight = region.x + region.width - 1;
  const regionBottom = region.y + region.height - 1;
  const pendingPoints: Point[] = [seed];
  while (pendingPoints.length > 0) {
    const { x: startX, y: rowY } = pendingPoints.pop()!;
    const rowStart = rowY * imageWidth;
    if (mask[rowStart + startX] || !isMatch(rowStart + startX)) {
      continue;
    }
    // Extend the run left and right from the start point.
    let runLeft = startX;
    while (runLeft > region.x && !mask[rowStart + runLeft - 1] && isMatch(rowStart + runLeft - 1)) {
      runLeft -= 1;
    }
    let runRight = startX;
    while (runRight < regionRight && !mask[rowStart + runRight + 1] && isMatch(rowStart + runRight + 1)) {
      runRight += 1;
    }
    mask.fill(1, rowStart + runLeft, rowStart + runRight + 1);
    // Queue one seed per matching stretch in the neighbouring rows (4-connected).
    for (const neighbourY of [rowY - 1, rowY + 1]) {
      if (neighbourY < region.y || neighbourY > regionBottom) {
        continue;
      }
      const neighbourStart = neighbourY * imageWidth;
      let isInsideStretch = false;
      for (let columnIndex = runLeft; columnIndex <= runRight; columnIndex += 1) {
        const pixelIndex = neighbourStart + columnIndex;
        const canFill = !mask[pixelIndex] && isMatch(pixelIndex);
        if (canFill && !isInsideStretch) {
          pendingPoints.push({ x: columnIndex, y: neighbourY });
        }
        isInsideStretch = canFill;
      }
    }
  }
}

/**
 * Paints the fill colour over a copy of the image wherever the mask is set
 * (the "modify layer pixels" behaviour).
 * @param image - Original layer pixels (not changed).
 * @param mask - Output of computeFillMask.
 * @param color - Fill colour.
 * @returns New pixel buffer.
 */
export function paintMaskOverImage(image: RgbaImage, mask: Uint8Array, color: RgbaColor): Uint8Array {
  const result = new Uint8Array(image.pixels);
  writeColorWhereMasked(result, mask, color);
  return result;
}

/**
 * Builds a transparent image holding only the filled pixels
 * (the "fill on a new layer" behaviour).
 * @param width - Image width.
 * @param height - Image height.
 * @param mask - Output of computeFillMask.
 * @param color - Fill colour.
 * @returns New pixel buffer.
 */
export function createImageFromMask(width: number, height: number, mask: Uint8Array, color: RgbaColor): Uint8Array {
  const result = new Uint8Array(width * height * 4);
  writeColorWhereMasked(result, mask, color);
  return result;
}

/**
 * Parses a "#rrggbb" colour (from an <input type="color">) as opaque.
 * @param hexColor - Colour string.
 * @returns The colour, or opaque black if the string is malformed.
 */
export function parseHexColor(hexColor: string): RgbaColor {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hexColor.trim());
  if (!match) {
    return { red: 0, green: 0, blue: 0, alpha: 255 };
  }
  return { red: parseInt(match[1]!, 16), green: parseInt(match[2]!, 16), blue: parseInt(match[3]!, 16), alpha: 255 };
}

/**
 * @param mask - Output of computeFillMask.
 * @returns How many pixels the fill would change.
 */
export function countMaskedPixels(mask: Uint8Array): number {
  let maskedCount = 0;
  for (const isMasked of mask) {
    maskedCount += isMasked;
  }
  return maskedCount;
}

/** Writes the colour into every masked pixel of a buffer, in place. */
function writeColorWhereMasked(pixels: Uint8Array, mask: Uint8Array, color: RgbaColor): void {
  for (let pixelIndex = 0; pixelIndex < mask.length; pixelIndex += 1) {
    if (mask[pixelIndex]) {
      const byteIndex = pixelIndex * 4;
      pixels[byteIndex] = color.red;
      pixels[byteIndex + 1] = color.green;
      pixels[byteIndex + 2] = color.blue;
      pixels[byteIndex + 3] = color.alpha;
    }
  }
}

/** Reads one pixel as a colour. */
function readPixel(pixels: Uint8Array, pixelIndex: number): RgbaColor {
  const byteIndex = pixelIndex * 4;
  return { red: pixels[byteIndex]!, green: pixels[byteIndex + 1]!, blue: pixels[byteIndex + 2]!, alpha: pixels[byteIndex + 3]! };
}

/**
 * Compares a pixel with a colour within a tolerance, reading bytes directly
 * (this runs once per pixel, so it allocates nothing). Two fully transparent
 * pixels always match: their RGB is invisible and often arbitrary.
 */
function pixelMatchesColor(pixels: Uint8Array, pixelIndex: number, target: RgbaColor, tolerance: number): boolean {
  const byteIndex = pixelIndex * 4;
  const alpha = pixels[byteIndex + 3]!;
  if (alpha === 0 && target.alpha === 0) {
    return true;
  }
  return (
    Math.abs(pixels[byteIndex]! - target.red) <= tolerance &&
    Math.abs(pixels[byteIndex + 1]! - target.green) <= tolerance &&
    Math.abs(pixels[byteIndex + 2]! - target.blue) <= tolerance &&
    Math.abs(alpha - target.alpha) <= tolerance
  );
}
