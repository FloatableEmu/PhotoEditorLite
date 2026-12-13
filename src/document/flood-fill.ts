/**
 * Paint bucket maths. Pure functions over straight-alpha RGBA8 buffers so
 * they can be unit tested without a GPU.
 *
 * The fill only looks at the active layer's own pixels (never the composite)
 * and only inside the layer's visible crop window.
 */
import { mapDocumentPointToUnitSquare, type Point, type Rect } from "./geometry";
import type { ImageLayer, RgbaColor } from "./document-model";

export type { RgbaColor } from "./document-model";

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
 * @param constraints - Optional allowed area and colour override (selection tools).
 * @returns One byte per image pixel: 0 = keep, FULL_FILL_STRENGTH = fill, between = partial.
 */
export function computeFillMask(
  image: RgbaImage,
  region: Rect,
  seed: Point,
  options: FillOptions,
  constraints: FillMaskConstraints = {},
): Uint8Array {
  const mask = new Uint8Array(image.width * image.height);
  const targetColor = constraints.targetColor ?? readPixel(image.pixels, seed.y * image.width + seed.x);
  const allowedMask = constraints.allowedMask;
  const distanceTo = (pixelIndex: number): number => computeColorDistance(image.pixels, pixelIndex, targetColor);
  const isMatch = (pixelIndex: number): boolean =>
    distanceTo(pixelIndex) <= options.tolerance && (!allowedMask || allowedMask[pixelIndex]! > 0);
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
  if (allowedMask) {
    scaleMaskByAllowed(mask, allowedMask);
  }
  return mask;
}

/** Optional limits for computeFillMask, used by the selection tools. */
export interface FillMaskConstraints {
  /**
   * One byte per image pixel: only pixels above 0 may match, and the result
   * is scaled by these values (a soft-edged shape gives a soft-edged result).
   */
  readonly allowedMask?: Uint8Array;
  /** Colour to match instead of the seed pixel's own colour. */
  readonly targetColor?: RgbaColor;
}

/**
 * Finds the pixel closest to a point that is allowed and matches a colour,
 * so a contiguous selection can start inside a shape even when the point
 * the user pressed lies outside it (an ellipse dragged from its corner).
 * @param image - Layer pixels.
 * @param region - Rectangle to search.
 * @param allowedMask - One byte per image pixel; 0 = not allowed.
 * @param targetColor - Colour to match.
 * @param tolerance - Largest colour distance that matches.
 * @param point - Preferred position, in image pixels.
 * @returns The nearest such pixel, or null when none matches.
 */
export function findNearestMatchingPixel(
  image: RgbaImage,
  region: Rect,
  allowedMask: Uint8Array,
  targetColor: RgbaColor,
  tolerance: number,
  point: Point,
): Point | null {
  let nearest: Point | null = null;
  let nearestDistanceSquared = Number.POSITIVE_INFINITY;
  forEachRegionPixel(image.width, region, (pixelIndex) => {
    if (!allowedMask[pixelIndex] || computeColorDistance(image.pixels, pixelIndex, targetColor) > tolerance) {
      return;
    }
    const pixelX = pixelIndex % image.width;
    const pixelY = (pixelIndex - pixelX) / image.width;
    const distanceSquared = (pixelX - point.x) ** 2 + (pixelY - point.y) ** 2;
    if (distanceSquared < nearestDistanceSquared) {
      nearestDistanceSquared = distanceSquared;
      nearest = { x: pixelX, y: pixelY };
    }
  });
  return nearest;
}

/** Multiplies each mask value by the allowed value (both 0..255). */
function scaleMaskByAllowed(mask: Uint8Array, allowedMask: Uint8Array): void {
  for (let pixelIndex = 0; pixelIndex < mask.length; pixelIndex += 1) {
    if (mask[pixelIndex]) {
      mask[pixelIndex] = Math.round((mask[pixelIndex]! * allowedMask[pixelIndex]!) / FULL_FILL_STRENGTH);
    }
  }
}

/**
 * Gives partial strength to pixels whose colour distance lies in the band
 * (tolerance, tolerance + edgeBlend]. Strength falls linearly across the band.
 *
 * Contiguous mode grows the blend outward from the fully filled area, one
 * neighbour (8-connected) at a time, and only ever steps to a pixel whose
 * colour is at least as far from the clicked colour as the one it came
 * from. That walks across an anti-aliased edge towards the outline's core
 * but never down the other side of it, so the blend cannot leak through.
 */
function addEdgeBlend(
  imageWidth: number,
  region: Rect,
  mask: Uint8Array,
  distanceTo: (pixelIndex: number) => number,
  options: FillOptions,
): void {
  const bandWidth = Math.min(MAX_EDGE_BLEND, options.edgeBlend);
  const strengthForDistance = (distance: number): number => {
    const distancePastTolerance = distance - options.tolerance;
    if (distancePastTolerance <= 0 || distancePastTolerance > bandWidth) {
      return 0;
    }
    // 1 step past the tolerance -> nearly full; at the end of the band -> faint (never 0 or full).
    return Math.max(1, Math.round((FULL_FILL_STRENGTH * (bandWidth + 1 - distancePastTolerance)) / (bandWidth + 1)));
  };
  if (!options.contiguous) {
    forEachRegionPixel(imageWidth, region, (pixelIndex) => {
      if (!mask[pixelIndex]) {
        mask[pixelIndex] = strengthForDistance(distanceTo(pixelIndex));
      }
    });
    return;
  }
  const regionRight = region.x + region.width - 1;
  const regionBottom = region.y + region.height - 1;
  /** Pixels already blended, waiting to spread to their neighbours. */
  const pendingPixels: number[] = [];
  /** Blends a pixel reached from a neighbour at fromDistance, if allowed. */
  const tryBlend = (pixelIndex: number, fromDistance: number): void => {
    if (mask[pixelIndex]) {
      return;
    }
    const distance = distanceTo(pixelIndex);
    const strength = distance >= fromDistance ? strengthForDistance(distance) : 0;
    if (strength > 0) {
      mask[pixelIndex] = strength;
      pendingPixels.push(pixelIndex);
    }
  };
  const visitNeighbours = (pixelIndex: number, fromDistance: number): void => {
    const columnIndex = pixelIndex % imageWidth;
    const rowIndex = (pixelIndex - columnIndex) / imageWidth;
    for (let neighbourY = Math.max(region.y, rowIndex - 1); neighbourY <= Math.min(regionBottom, rowIndex + 1); neighbourY += 1) {
      for (let neighbourX = Math.max(region.x, columnIndex - 1); neighbourX <= Math.min(regionRight, columnIndex + 1); neighbourX += 1) {
        tryBlend(neighbourY * imageWidth + neighbourX, fromDistance);
      }
    }
  };
  // Seed: every pixel touching the full fill (a full pixel counts as distance 0).
  forEachRegionPixel(imageWidth, region, (pixelIndex) => {
    if (mask[pixelIndex] === FULL_FILL_STRENGTH) {
      visitNeighbours(pixelIndex, 0);
    }
  });
  while (pendingPixels.length > 0) {
    const pixelIndex = pendingPixels.pop()!;
    visitNeighbours(pixelIndex, distanceTo(pixelIndex));
  }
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
 * Caps coverage by a mask, in place, so a feathered fill still never
 * reaches past a selection (and a soft selection gives a soft fill).
 * @param coverage - Output of computeFillCoverage (values changed in place).
 * @param limitMask - One byte per image pixel, 0..255.
 * @param imageWidth - Width of the image both cover.
 */
export function limitCoverageByMask(coverage: FillCoverage, limitMask: Uint8Array, imageWidth: number): void {
  const { box, values } = coverage;
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    const maskRowStart = (box.y + rowIndex) * imageWidth + box.x;
    for (let columnIndex = 0; columnIndex < box.width; columnIndex += 1) {
      values[rowIndex * box.width + columnIndex]! *= limitMask[maskRowStart + columnIndex]! / FULL_FILL_STRENGTH;
    }
  }
}

/** What a fill paints and what it replaces. */
export interface FillPaint {
  /** Fill colour. */
  readonly color: RgbaColor;
  /** Colour of the clicked pixel: the "background" the fill replaces. */
  readonly targetColor: RgbaColor;
  /** Tolerance used for the mask; pixels within it are replaced outright. */
  readonly tolerance: number;
}

/**
 * Applies the fill to a copy of the image (the "modify layer pixels"
 * behaviour). Full-strength pixels within the tolerance become the fill
 * colour. Partly covered pixels are treated as a mix of the clicked colour
 * and something else (an outline): only the clicked-colour part is swapped
 * for the fill colour. For black line art on transparency this puts the fill
 * behind the anti-aliased edge, so no halo is left.
 * @param image - Original layer pixels (not changed).
 * @param coverage - Output of computeFillCoverage.
 * @param paint - Fill colour, clicked colour and tolerance.
 * @returns New pixel buffer.
 */
export function paintCoverageOverImage(image: RgbaImage, coverage: FillCoverage, paint: FillPaint): Uint8Array {
  const result = new Uint8Array(image.pixels);
  forEachCoveredPixel(image.width, coverage, (byteIndex, strength) => {
    writeFilledPixel(image.pixels, byteIndex, strength, paint, result);
  });
  return result;
}

/**
 * Builds the "fill on a new layer" image: transparent except where the fill
 * changes a pixel, which holds the filled result. Placed above the original,
 * it shows the same picture as filling the layer itself.
 * @param image - Original layer pixels (not changed).
 * @param coverage - Output of computeFillCoverage.
 * @param paint - Fill colour, clicked colour and tolerance.
 * @returns New pixel buffer.
 */
export function createImageFromCoverage(image: RgbaImage, coverage: FillCoverage, paint: FillPaint): Uint8Array {
  const result = new Uint8Array(image.width * image.height * 4);
  forEachCoveredPixel(image.width, coverage, (byteIndex, strength) => {
    writeFilledPixel(image.pixels, byteIndex, strength, paint, result);
  });
  return result;
}

/**
 * Computes one filled pixel and writes it to the output (untouched pixels
 * are not written, so a new-layer image stays transparent there).
 *
 * Works in premultiplied space: result = pixel + strength * (fill - clicked).
 * The strength is capped at the share of the pixel that can be the clicked
 * colour (1 - distance / 255), so a feathered edge never paints over a
 * contrasting outline, only the background part of an edge pixel.
 */
function writeFilledPixel(source: Uint8Array, byteIndex: number, coverageStrength: number, paint: FillPaint, output: Uint8Array): void {
  const distance = computeColorDistance(source, byteIndex / 4, paint.targetColor);
  const strength = distance <= paint.tolerance ? coverageStrength : Math.min(coverageStrength, 1 - distance / 255);
  if (strength <= 0) {
    return;
  }
  if (strength >= 1) {
    output[byteIndex] = paint.color.red;
    output[byteIndex + 1] = paint.color.green;
    output[byteIndex + 2] = paint.color.blue;
    output[byteIndex + 3] = paint.color.alpha;
    return;
  }
  const pixelAlpha = source[byteIndex + 3]!;
  const fillAlpha = paint.color.alpha;
  const targetAlpha = paint.targetColor.alpha;
  const outputAlpha = clampByte(pixelAlpha + strength * (fillAlpha - targetAlpha));
  if (outputAlpha <= 0) {
    output.fill(0, byteIndex, byteIndex + 4);
    return;
  }
  /** One colour channel: premultiply, swap the clicked share for the fill, unpremultiply. */
  const blendChannel = (pixelChannel: number, fillChannel: number, targetChannel: number): number => {
    const premultipliedValue =
      (pixelChannel * pixelAlpha + strength * (fillChannel * fillAlpha - targetChannel * targetAlpha)) / 255;
    return clampByte((Math.min(outputAlpha, Math.max(0, premultipliedValue)) * 255) / outputAlpha);
  };
  output[byteIndex] = blendChannel(source[byteIndex]!, paint.color.red, paint.targetColor.red);
  output[byteIndex + 1] = blendChannel(source[byteIndex + 1]!, paint.color.green, paint.targetColor.green);
  output[byteIndex + 2] = blendChannel(source[byteIndex + 2]!, paint.color.blue, paint.targetColor.blue);
  output[byteIndex + 3] = Math.round(outputAlpha);
}

/** @returns The value rounded and limited to 0..255. */
function clampByte(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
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

/**
 * @param mask - One byte per image pixel.
 * @param imageWidth - Width of the image the mask covers.
 * @param region - Rectangle to search.
 * @returns The smallest rectangle holding every set mask pixel inside the region, or null.
 */
export function findMaskBounds(mask: Uint8Array, imageWidth: number, region: Rect): Rect | null {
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
 * Formats a colour for an <input type="color"> (alpha is dropped).
 * @param color - Colour to format.
 * @returns "#rrggbb".
 */
export function formatHexColor(color: RgbaColor): string {
  const toHexByte = (channel: number): string => Math.round(Math.min(255, Math.max(0, channel))).toString(16).padStart(2, "0");
  return `#${toHexByte(color.red)}${toHexByte(color.green)}${toHexByte(color.blue)}`;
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

/**
 * @param image - Layer pixels.
 * @param point - Pixel position.
 * @returns The colour there (the fill's clicked colour).
 */
export function readPixelColor(image: RgbaImage, point: Point): RgbaColor {
  return readPixel(image.pixels, point.y * image.width + point.x);
}

/** Reads one pixel as a colour. */
function readPixel(pixels: Uint8Array, pixelIndex: number): RgbaColor {
  const byteIndex = pixelIndex * 4;
  return { red: pixels[byteIndex]!, green: pixels[byteIndex + 1]!, blue: pixels[byteIndex + 2]!, alpha: pixels[byteIndex + 3]! };
}

/**
 * Colour distance between a pixel and a colour, 0..255: the largest
 * difference of any channel after premultiplying by alpha. Premultiplying
 * makes a faint pixel close to a transparent one whatever its RGB, so the
 * soft edge of line art on transparency is measured by how opaque it is.
 * For opaque colours this is the plain largest RGB difference.
 * Reads bytes directly (runs once per pixel, allocates nothing).
 */
function computeColorDistance(pixels: Uint8Array, pixelIndex: number, target: RgbaColor): number {
  const byteIndex = pixelIndex * 4;
  const alpha = pixels[byteIndex + 3]!;
  const channelDistance = (pixelChannel: number, targetChannel: number): number =>
    Math.abs(pixelChannel * alpha - targetChannel * target.alpha) / 255;
  return Math.max(
    channelDistance(pixels[byteIndex]!, target.red),
    channelDistance(pixels[byteIndex + 1]!, target.green),
    channelDistance(pixels[byteIndex + 2]!, target.blue),
    Math.abs(alpha - target.alpha),
  );
}
