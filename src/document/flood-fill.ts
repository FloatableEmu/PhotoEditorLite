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
  /**
   * Colour band (0..255) just past the tolerance that is filled partially:
   * a pixel 1 step past the tolerance is filled almost fully, one at the far
   * end of the band only faintly. Blends anti-aliased outlines without halos.
   * 0 = hard cut at the tolerance.
   */
  readonly edgeBlend: number;
}

/** Mask value of a pixel that is filled completely. */
export const FULL_FILL_STRENGTH = 255;

/** A straight-alpha RGBA8 image held in CPU memory. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  /** width * height * 4 bytes, rows top to bottom. */
  readonly pixels: Uint8Array;
}

/** Largest tolerance value (matches everything). */
export const MAX_FILL_TOLERANCE = 255;
/** Largest edge blend band. */
export const MAX_EDGE_BLEND = 255;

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
 * Works out how strongly each pixel is filled by a paint bucket click.
 * Pixels within the tolerance are filled completely. With an edge blend,
 * pixels a little past the tolerance get a partial fill; in contiguous mode
 * only those touching the fully filled area (8 neighbours), so the blend
 * hugs the fill's edge and cannot leak through outlines.
 * Fully transparent pixels all count as the same colour, whatever RGB they hold.
 * @param image - Layer pixels.
 * @param region - Integer rectangle the fill is limited to.
 * @param seed - Clicked pixel (must lie inside region).
 * @param options - Tolerance, contiguous mode and edge blend.
 * @returns One byte per image pixel: 0 = keep, FULL_FILL_STRENGTH = fill, between = partial.
 */
export function computeFillMask(image: RgbaImage, region: Rect, seed: Point, options: FillOptions): Uint8Array {
  const mask = new Uint8Array(image.width * image.height);
  const targetColor = readPixel(image.pixels, seed.y * image.width + seed.x);
  const distanceTo = (pixelIndex: number): number => computeColorDistance(image.pixels, pixelIndex, targetColor);
  const isMatch = (pixelIndex: number): boolean => distanceTo(pixelIndex) <= options.tolerance;
  if (options.contiguous) {
    fillContiguousRuns(image.width, region, seed, mask, isMatch);
  } else {
    forEachRegionPixel(image.width, region, (pixelIndex) => {
      if (isMatch(pixelIndex)) {
        mask[pixelIndex] = FULL_FILL_STRENGTH;
      }
    });
  }
  if (options.edgeBlend > 0) {
    addEdgeBlend(image.width, region, mask, distanceTo, options);
  }
  return mask;
}

/**
 * Gives partial strength to pixels whose colour distance lies in the band
 * (tolerance, tolerance + edgeBlend]. Strength falls linearly across the band.
 * Only reads FULL_FILL_STRENGTH neighbours, so pixels added here never
 * extend the blend further.
 */
function addEdgeBlend(
  imageWidth: number,
  region: Rect,
  mask: Uint8Array,
  distanceTo: (pixelIndex: number) => number,
  options: FillOptions,
): void {
  const bandWidth = Math.min(MAX_EDGE_BLEND, options.edgeBlend);
  const regionRight = region.x + region.width - 1;
  const regionBottom = region.y + region.height - 1;
  const touchesFullFill = (columnIndex: number, rowIndex: number): boolean => {
    for (let neighbourY = Math.max(region.y, rowIndex - 1); neighbourY <= Math.min(regionBottom, rowIndex + 1); neighbourY += 1) {
      for (let neighbourX = Math.max(region.x, columnIndex - 1); neighbourX <= Math.min(regionRight, columnIndex + 1); neighbourX += 1) {
        if (mask[neighbourY * imageWidth + neighbourX] === FULL_FILL_STRENGTH) {
          return true;
        }
      }
    }
    return false;
  };
  forEachRegionPixel(imageWidth, region, (pixelIndex, columnIndex, rowIndex) => {
    if (mask[pixelIndex]) {
      return;
    }
    const distancePastTolerance = distanceTo(pixelIndex) - options.tolerance;
    if (distancePastTolerance <= 0 || distancePastTolerance > bandWidth) {
      return;
    }
    if (options.contiguous && !touchesFullFill(columnIndex, rowIndex)) {
      return;
    }
    // 1 step past the tolerance -> nearly full; at the end of the band -> faint (never 0 or full).
    mask[pixelIndex] = Math.max(1, Math.round((FULL_FILL_STRENGTH * (bandWidth + 1 - distancePastTolerance)) / (bandWidth + 1)));
  });
}

/** Calls back for every pixel of a region, in reading order. */
function forEachRegionPixel(
  imageWidth: number,
  region: Rect,
  visit: (pixelIndex: number, columnIndex: number, rowIndex: number) => void,
): void {
  for (let rowIndex = region.y; rowIndex < region.y + region.height; rowIndex += 1) {
    for (let columnIndex = region.x; columnIndex < region.x + region.width; columnIndex += 1) {
      visit(rowIndex * imageWidth + columnIndex, columnIndex, rowIndex);
    }
  }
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
    mask.fill(FULL_FILL_STRENGTH, rowStart + runLeft, rowStart + runRight + 1);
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

/** Largest feather radius offered, in source pixels. */
export const MAX_FEATHER_RADIUS_PX = 250;

/**
 * How strongly each pixel is filled, 0..1, inside a bounding box. Only the
 * box around the filled area (plus the feather spread) is stored, so a small
 * fill on a huge layer stays cheap.
 */
export interface FillCoverage {
  /** Box in image pixels that holds every non-zero coverage value. */
  readonly box: Rect;
  /** box.width * box.height values, rows top to bottom. */
  readonly values: Float32Array;
}

/**
 * Turns a hard fill mask into soft coverage. With radius 0 the coverage is
 * exactly the mask. Otherwise the mask is blurred (two box-blur passes per
 * axis, close to a Gaussian), so edges fade over roughly 2 x radius pixels,
 * half inside and half outside the original edge, like Photoshop's feather.
 * The fade never leaves the fill region (the layer's crop window).
 * @param mask - Output of computeFillMask.
 * @param imageWidth - Width of the layer image.
 * @param region - Fill region the coverage must stay inside.
 * @param featherRadius - Softness in pixels (0 = hard edge).
 * @returns Coverage, or null when the mask is empty.
 */
export function computeFillCoverage(mask: Uint8Array, imageWidth: number, region: Rect, featherRadius: number): FillCoverage | null {
  const maskBounds = findMaskBounds(mask, imageWidth, region);
  if (!maskBounds) {
    return null;
  }
  const passRadius = Math.ceil(Math.min(MAX_FEATHER_RADIUS_PX, Math.max(0, featherRadius)) / 2);
  const spread = passRadius * 2;
  const left = Math.max(region.x, maskBounds.x - spread);
  const top = Math.max(region.y, maskBounds.y - spread);
  const right = Math.min(region.x + region.width, maskBounds.x + maskBounds.width + spread);
  const bottom = Math.min(region.y + region.height, maskBounds.y + maskBounds.height + spread);
  const box = { x: left, y: top, width: right - left, height: bottom - top };
  const values = new Float32Array(box.width * box.height);
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    const maskRowStart = (box.y + rowIndex) * imageWidth + box.x;
    for (let columnIndex = 0; columnIndex < box.width; columnIndex += 1) {
      values[rowIndex * box.width + columnIndex] = mask[maskRowStart + columnIndex]! / FULL_FILL_STRENGTH;
    }
  }
  if (passRadius > 0) {
    const scratch = new Float32Array(Math.max(box.width, box.height));
    for (let passIndex = 0; passIndex < 2; passIndex += 1) {
      boxBlurLines(values, box.width, box.height, passRadius, "rows", scratch);
      boxBlurLines(values, box.width, box.height, passRadius, "columns", scratch);
    }
  }
  return { box, values };
}

/**
 * Paints the fill colour over a copy of the image, blended by coverage
 * (the "modify layer pixels" behaviour). Full coverage replaces the pixel
 * outright; partial coverage composites the colour over it (source-over).
 * @param image - Original layer pixels (not changed).
 * @param coverage - Output of computeFillCoverage.
 * @param color - Fill colour.
 * @returns New pixel buffer.
 */
export function paintCoverageOverImage(image: RgbaImage, coverage: FillCoverage, color: RgbaColor): Uint8Array {
  const result = new Uint8Array(image.pixels);
  forEachCoveredPixel(image.width, coverage, (byteIndex, strength) => {
    const sourceAlpha = (color.alpha / 255) * strength;
    const destinationAlpha = result[byteIndex + 3]! / 255;
    const outputAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
    if (outputAlpha <= 0) {
      return;
    }
    // Straight-alpha source-over, one channel at a time.
    const blendChannel = (sourceChannel: number, destinationChannel: number): number =>
      Math.round((sourceChannel * sourceAlpha + destinationChannel * destinationAlpha * (1 - sourceAlpha)) / outputAlpha);
    result[byteIndex] = blendChannel(color.red, result[byteIndex]!);
    result[byteIndex + 1] = blendChannel(color.green, result[byteIndex + 1]!);
    result[byteIndex + 2] = blendChannel(color.blue, result[byteIndex + 2]!);
    result[byteIndex + 3] = Math.round(outputAlpha * 255);
  });
  return result;
}

/**
 * Builds a transparent image holding only the fill, its alpha following the
 * coverage (the "fill on a new layer" behaviour).
 * @param width - Image width.
 * @param height - Image height.
 * @param coverage - Output of computeFillCoverage.
 * @param color - Fill colour.
 * @returns New pixel buffer.
 */
export function createImageFromCoverage(width: number, height: number, coverage: FillCoverage, color: RgbaColor): Uint8Array {
  const result = new Uint8Array(width * height * 4);
  forEachCoveredPixel(width, coverage, (byteIndex, strength) => {
    result[byteIndex] = color.red;
    result[byteIndex + 1] = color.green;
    result[byteIndex + 2] = color.blue;
    result[byteIndex + 3] = Math.round(color.alpha * strength);
  });
  return result;
}

/**
 * Calls back for every pixel with coverage above zero.
 * Values within a hair of 1 count as exactly 1, so blur round-off never
 * leaves a fully covered pixel a shade short.
 */
function forEachCoveredPixel(imageWidth: number, coverage: FillCoverage, visit: (byteIndex: number, strength: number) => void): void {
  const { box, values } = coverage;
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < box.width; columnIndex += 1) {
      const rawStrength = values[rowIndex * box.width + columnIndex]!;
      if (rawStrength <= 1e-6) {
        continue;
      }
      const strength = rawStrength >= 1 - 1e-6 ? 1 : rawStrength;
      visit(((box.y + rowIndex) * imageWidth + box.x + columnIndex) * 4, strength);
    }
  }
}

/** @returns The smallest rectangle holding every set mask pixel inside the region, or null. */
function findMaskBounds(mask: Uint8Array, imageWidth: number, region: Rect): Rect | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let rowIndex = region.y; rowIndex < region.y + region.height; rowIndex += 1) {
    for (let columnIndex = region.x; columnIndex < region.x + region.width; columnIndex += 1) {
      if (mask[rowIndex * imageWidth + columnIndex]) {
        minX = Math.min(minX, columnIndex);
        maxX = Math.max(maxX, columnIndex);
        minY = Math.min(minY, rowIndex);
        maxY = Math.max(maxY, rowIndex);
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * One box-blur pass along every row or every column, in place, using a
 * running sum (cost independent of radius). Past the ends of a line the edge
 * value repeats, so a fill that reaches the layer's edge stays solid there
 * instead of fading out. (Where the box was widened past the fill, the
 * repeated edge value is 0, so that side still fades.)
 * @param values - Grid of width * height values.
 * @param width - Grid width.
 * @param height - Grid height.
 * @param radius - Box half-width; the box spans 2 * radius + 1 pixels.
 * @param direction - Blur along rows or along columns.
 * @param scratch - Buffer at least as long as the longest line.
 */
function boxBlurLines(
  values: Float32Array,
  width: number,
  height: number,
  radius: number,
  direction: "rows" | "columns",
  scratch: Float32Array,
): void {
  const lineCount = direction === "rows" ? height : width;
  const lineLength = direction === "rows" ? width : height;
  const stride = direction === "rows" ? 1 : width;
  const boxSize = radius * 2 + 1;
  for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
    const lineStart = direction === "rows" ? lineIndex * width : lineIndex;
    for (let position = 0; position < lineLength; position += 1) {
      scratch[position] = values[lineStart + position * stride]!;
    }
    const lastPosition = lineLength - 1;
    const sampleAt = (position: number): number => scratch[Math.min(lastPosition, Math.max(0, position))]!;
    // Sum of the window centred on position 0.
    let windowSum = 0;
    for (let offset = -radius; offset <= radius; offset += 1) {
      windowSum += sampleAt(offset);
    }
    for (let position = 0; position < lineLength; position += 1) {
      values[lineStart + position * stride] = windowSum / boxSize;
      windowSum += sampleAt(position + radius + 1) - sampleAt(position - radius);
    }
  }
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
 * @returns How many pixels the fill would change, fully or partly.
 */
export function countMaskedPixels(mask: Uint8Array): number {
  let maskedCount = 0;
  for (const strength of mask) {
    if (strength > 0) {
      maskedCount += 1;
    }
  }
  return maskedCount;
}

/** Reads one pixel as a colour. */
function readPixel(pixels: Uint8Array, pixelIndex: number): RgbaColor {
  const byteIndex = pixelIndex * 4;
  return { red: pixels[byteIndex]!, green: pixels[byteIndex + 1]!, blue: pixels[byteIndex + 2]!, alpha: pixels[byteIndex + 3]! };
}

/**
 * Colour distance between a pixel and a colour: the largest difference of
 * any RGBA channel, 0..255. Reads bytes directly (this runs once per pixel,
 * so it allocates nothing). Two fully transparent pixels are distance 0:
 * their RGB is invisible and often arbitrary.
 */
function computeColorDistance(pixels: Uint8Array, pixelIndex: number, target: RgbaColor): number {
  const byteIndex = pixelIndex * 4;
  const alpha = pixels[byteIndex + 3]!;
  if (alpha === 0 && target.alpha === 0) {
    return 0;
  }
  return Math.max(
    Math.abs(pixels[byteIndex]! - target.red),
    Math.abs(pixels[byteIndex + 1]! - target.green),
    Math.abs(pixels[byteIndex + 2]! - target.blue),
    Math.abs(alpha - target.alpha),
  );
}
