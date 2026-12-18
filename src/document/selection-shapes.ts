/**
 * Turns selection gestures into canvas masks: rectangles, ellipses, lassos
 * and polygons all become polygons and share one anti-aliased scanline
 * rasterizer; brush strokes become a row of round dabs.
 *
 * Pure functions over canvas-sized Uint8 masks (0..255), unit tested
 * without a GPU.
 */
import type { Point, Rect } from "./geometry";

/** Shapes offered by Shaped Select. */
export type SelectionShape = "rectangle" | "ellipse" | "lasso" | "polygon";

/** Vertical sub-samples per pixel row; also the edge smoothness of the rasterizer. */
const SUBSAMPLES_PER_ROW = 4;
/** Coverage of a fully covered pixel. */
const FULL_COVERAGE = 255;

/**
 * The rectangle a drag describes.
 * @param dragStart - Where the drag began, in document pixels.
 * @param pointer - Current pointer position.
 * @param keepSquare - Shift: equal width and height.
 * @param fromCentre - Alt: dragStart is the centre instead of a corner.
 * @returns Rectangle with non-negative width and height.
 */
export function computeDragRect(dragStart: Point, pointer: Point, keepSquare: boolean, fromCentre: boolean): Rect {
  let deltaX = pointer.x - dragStart.x;
  let deltaY = pointer.y - dragStart.y;
  if (keepSquare) {
    const side = Math.max(Math.abs(deltaX), Math.abs(deltaY));
    deltaX = Math.sign(deltaX || 1) * side;
    deltaY = Math.sign(deltaY || 1) * side;
  }
  const cornerA = fromCentre ? { x: dragStart.x - deltaX, y: dragStart.y - deltaY } : dragStart;
  const cornerB = { x: dragStart.x + deltaX, y: dragStart.y + deltaY };
  return {
    x: Math.min(cornerA.x, cornerB.x),
    y: Math.min(cornerA.y, cornerB.y),
    width: Math.abs(cornerB.x - cornerA.x),
    height: Math.abs(cornerB.y - cornerA.y),
  };
}

/**
 * A rectangle snapped to whole pixels, as a polygon (marquees select whole pixels).
 * @param rect - Rectangle in document pixels.
 * @returns Four corners.
 */
export function createRectanglePolygon(rect: Rect): Point[] {
  const left = Math.round(rect.x);
  const top = Math.round(rect.y);
  const right = Math.round(rect.x + rect.width);
  const bottom = Math.round(rect.y + rect.height);
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
}

/**
 * An ellipse inscribed in a rectangle, as a polygon fine enough that its
 * segments are never longer than about two pixels.
 * @param rect - Bounding rectangle in document pixels.
 * @returns Points around the ellipse.
 */
export function createEllipsePolygon(rect: Rect): Point[] {
  const radiusX = rect.width / 2;
  const radiusY = rect.height / 2;
  const centre = { x: rect.x + radiusX, y: rect.y + radiusY };
  const approximatePerimeter = 2 * Math.PI * Math.sqrt((radiusX * radiusX + radiusY * radiusY) / 2);
  const segmentCount = Math.max(32, Math.ceil(approximatePerimeter / 2));
  const points: Point[] = [];
  for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
    const angle = (segmentIndex / segmentCount) * 2 * Math.PI;
    points.push({ x: centre.x + radiusX * Math.cos(angle), y: centre.y + radiusY * Math.sin(angle) });
  }
  return points;
}

/**
 * Fills a closed polygon into a canvas mask with anti-aliased edges
 * (even-odd rule, so a lasso that crosses itself leaves the crossed loop out,
 * as in Photoshop). Each pixel row is sampled at four heights; along each
 * sample line partial pixels get their exact covered fraction.
 * @param polygon - Points in document pixels; the last connects back to the first.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns canvasWidth * canvasHeight bytes, 0..255.
 */
export function rasterizePolygon(polygon: readonly Point[], canvasWidth: number, canvasHeight: number): Uint8Array {
  const mask = new Uint8Array(canvasWidth * canvasHeight);
  if (polygon.length < 3) {
    return mask;
  }
  const firstRow = Math.max(0, Math.floor(Math.min(...polygon.map((point) => point.y))));
  const lastRow = Math.min(canvasHeight - 1, Math.ceil(Math.max(...polygon.map((point) => point.y))));
  const rowCoverage = new Float32Array(canvasWidth);
  for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex += 1) {
    rowCoverage.fill(0);
    for (let subsampleIndex = 0; subsampleIndex < SUBSAMPLES_PER_ROW; subsampleIndex += 1) {
      const sampleY = rowIndex + (subsampleIndex + 0.5) / SUBSAMPLES_PER_ROW;
      const crossings = findEdgeCrossings(polygon, sampleY);
      for (let crossingIndex = 0; crossingIndex + 1 < crossings.length; crossingIndex += 2) {
        addSpanCoverage(rowCoverage, crossings[crossingIndex]!, crossings[crossingIndex + 1]!, 1 / SUBSAMPLES_PER_ROW);
      }
    }
    const rowStart = rowIndex * canvasWidth;
    for (let columnIndex = 0; columnIndex < canvasWidth; columnIndex += 1) {
      mask[rowStart + columnIndex] = Math.round(Math.min(1, rowCoverage[columnIndex]!) * FULL_COVERAGE);
    }
  }
  return mask;
}

/**
 * Spreads dab centres along a stroke path at an even spacing, starting at
 * the first point. Carries the leftover distance between segments, so dabs
 * stay evenly spaced however the pointer events arrive.
 * @param path - Pointer positions in document pixels.
 * @param spacingPx - Distance between dabs (at least 0.5 px).
 * @returns Dab centres.
 */
export function placeDabsAlongPath(path: readonly Point[], spacingPx: number): Point[] {
  const spacer = new DabSpacer(spacingPx);
  return path.flatMap((point) => spacer.addPoint(point));
}

/**
 * Spreads dab centres evenly along a path that arrives one point at a time
 * (pointer events), carrying the leftover distance between segments.
 */
export class DabSpacer {
  private lastPoint: Point | null = null;
  private distanceSinceLastDab = 0;
  private readonly spacing: number;

  /** @param spacingPx - Distance between dabs (at least 0.5 px). */
  constructor(spacingPx: number) {
    this.spacing = Math.max(0.5, spacingPx);
  }

  /**
   * @param point - Next pointer position in document pixels.
   * @returns The dab centres this point adds (the first point is always a dab).
   */
  addPoint(point: Point): Point[] {
    const segmentStart = this.lastPoint;
    this.lastPoint = point;
    if (!segmentStart) {
      return [point];
    }
    const dabs: Point[] = [];
    const segmentLength = Math.hypot(point.x - segmentStart.x, point.y - segmentStart.y);
    let travelled = this.spacing - this.distanceSinceLastDab;
    while (travelled <= segmentLength) {
      const fraction = travelled / segmentLength;
      dabs.push({ x: segmentStart.x + fraction * (point.x - segmentStart.x), y: segmentStart.y + fraction * (point.y - segmentStart.y) });
      travelled += this.spacing;
    }
    this.distanceSinceLastDab = segmentLength - (travelled - this.spacing);
    return dabs;
  }
}

/**
 * Strength of a round dab at a distance from its centre. Full inside
 * hardness * radius, then a smooth fall to 0 at the radius. A hard dab
 * (hardness 1) still gets a one-pixel soft rim so its edge is not jagged.
 * @param distance - Distance from the dab centre, in pixels.
 * @param radius - Dab radius in pixels.
 * @param hardness - 0 (soft all the way in) .. 1 (hard).
 * @returns 0..1.
 */
export function computeDabStrength(distance: number, radius: number, hardness: number): number {
  const solidRadius = Math.min(radius * Math.min(1, Math.max(0, hardness)), radius - 0.5);
  if (distance <= solidRadius) {
    return 1;
  }
  const falloffWidth = Math.max(radius + 0.5 - solidRadius, 1e-6);
  const fraction = Math.min(1, (distance - solidRadius) / falloffWidth);
  // Smoothstep from 1 down to 0.
  return 1 - fraction * fraction * (3 - 2 * fraction);
}

/**
 * Stamps round dabs into a mask, keeping the strongest value per pixel so
 * overlapping dabs never build up past full strength.
 * @param mask - Canvas-sized mask (changed in place).
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @param dabCentres - Dab positions in document pixels.
 * @param diameterPx - Brush size.
 * @param hardness - 0..1, see computeDabStrength.
 * @returns The box of pixels touched, or null when none were.
 */
export function stampDabs(
  mask: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  dabCentres: readonly Point[],
  diameterPx: number,
  hardness: number,
): Rect | null {
  const radius = Math.max(0.5, diameterPx / 2);
  let touchedLeft = canvasWidth;
  let touchedTop = canvasHeight;
  let touchedRight = -1;
  let touchedBottom = -1;
  for (const centre of dabCentres) {
    const left = Math.max(0, Math.floor(centre.x - radius - 1));
    const right = Math.min(canvasWidth - 1, Math.ceil(centre.x + radius + 1));
    const top = Math.max(0, Math.floor(centre.y - radius - 1));
    const bottom = Math.min(canvasHeight - 1, Math.ceil(centre.y + radius + 1));
    for (let pixelY = top; pixelY <= bottom; pixelY += 1) {
      for (let pixelX = left; pixelX <= right; pixelX += 1) {
        const distance = Math.hypot(pixelX + 0.5 - centre.x, pixelY + 0.5 - centre.y);
        const strength = Math.round(computeDabStrength(distance, radius, hardness) * FULL_COVERAGE);
        const pixelIndex = pixelY * canvasWidth + pixelX;
        if (strength > mask[pixelIndex]!) {
          mask[pixelIndex] = strength;
        }
      }
    }
    if (right >= left && bottom >= top) {
      touchedLeft = Math.min(touchedLeft, left);
      touchedTop = Math.min(touchedTop, top);
      touchedRight = Math.max(touchedRight, right);
      touchedBottom = Math.max(touchedBottom, bottom);
    }
  }
  return touchedRight < 0 ? null : { x: touchedLeft, y: touchedTop, width: touchedRight - touchedLeft + 1, height: touchedBottom - touchedTop + 1 };
}

/** @returns Sorted x positions where the polygon's edges cross a horizontal line. */
function findEdgeCrossings(polygon: readonly Point[], sampleY: number): number[] {
  const crossings: number[] = [];
  for (let pointIndex = 0; pointIndex < polygon.length; pointIndex += 1) {
    const edgeStart = polygon[pointIndex]!;
    const edgeEnd = polygon[(pointIndex + 1) % polygon.length]!;
    // Half-open test, so a vertex exactly on the line is counted once.
    const crosses = (edgeStart.y <= sampleY && edgeEnd.y > sampleY) || (edgeEnd.y <= sampleY && edgeStart.y > sampleY);
    if (crosses) {
      const fraction = (sampleY - edgeStart.y) / (edgeEnd.y - edgeStart.y);
      crossings.push(edgeStart.x + fraction * (edgeEnd.x - edgeStart.x));
    }
  }
  return crossings.sort((first, second) => first - second);
}

/** Adds weight times the covered fraction of each pixel between spanStart and spanEnd. */
function addSpanCoverage(rowCoverage: Float32Array, spanStart: number, spanEnd: number, weight: number): void {
  const clampedStart = Math.max(0, spanStart);
  const clampedEnd = Math.min(rowCoverage.length, spanEnd);
  if (clampedEnd <= clampedStart) {
    return;
  }
  const firstPixel = Math.floor(clampedStart);
  const lastPixel = Math.min(rowCoverage.length - 1, Math.ceil(clampedEnd) - 1);
  for (let pixelX = firstPixel; pixelX <= lastPixel; pixelX += 1) {
    const coveredFraction = Math.min(clampedEnd, pixelX + 1) - Math.max(clampedStart, pixelX);
    rowCoverage[pixelX]! += weight * coveredFraction;
  }
}
