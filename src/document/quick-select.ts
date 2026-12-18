/**
 * Quick Select (Shift+Q): a smart selection brush. Each dab samples the
 * active layer's colour under its centre and grows a contiguous area of
 * similar colour out from there (the magic wand's flood fill), but only
 * within a "reach" circle around the dab, so one dab on a flat background
 * cannot flood the whole layer, and each dab stays cheap on a big layer.
 *
 * A stroke gathers its dabs into one piece (per-pixel max). With Close gaps
 * on, the hairline seams between neighbouring dabs are filled the same way
 * as between an added piece and the current selection.
 *
 * Pure functions plus one small stroke class, unit tested without a GPU.
 */
import type { ImageLayer } from "./document-model";
import { computeFillMask, computeFillRegion, mapDocumentPointToSourcePixel, type FillOptions, type RgbaImage } from "./flood-fill";
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  expandRect,
  intersectRect,
  invertMatrix3,
  unionRect,
  type Point,
  type Rect,
} from "./geometry";
import {
  bridgeSelectionGaps,
  combineSelections,
  createSelectionFromWindow,
  limitMaskByAlpha,
  mapLayerValuesToCanvasWindow,
  type SelectionMask,
} from "./selection-mask";

/** Reach as a multiple of the brush radius: 1 = the brush footprint only. */
export const DEFAULT_QUICK_SELECT_REACH = 3;
export const MAX_QUICK_SELECT_REACH = 10;

/** Settings read once when a stroke starts. */
export interface QuickSelectSettings {
  /** How far (canvas pixels) one dab may grow from its centre. */
  readonly reachRadiusPx: number;
  /** Tolerance and edge blend. Contiguous is ignored: Quick Select always grows through connected pixels. */
  readonly fillOptions: FillOptions;
  /** Off: transparent pixels are never selected, half-transparent ones half (by alpha). */
  readonly includeTransparentPixels: boolean;
  /** Widest seam (canvas pixels) filled between dabs; 0 = off. */
  readonly closeGapsPx: number;
}

/** The canvas and the layer a stroke samples. */
export interface QuickSelectSource {
  readonly layer: ImageLayer;
  readonly layerImage: RgbaImage;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

/**
 * Grows one dab: the connected area around the dab centre whose colour
 * matches the colour under that centre, cut to the reach circle.
 * @param source - Layer pixels and canvas size.
 * @param centre - Dab centre in canvas pixels.
 * @param settings - Stroke settings.
 * @returns The dab's piece of selection in canvas pixels, or null when the centre is off the layer or nothing matched.
 */
export function computeQuickSelectDab(source: QuickSelectSource, centre: Point, settings: QuickSelectSettings): SelectionMask | null {
  const { layer, layerImage } = source;
  const seedPixel = mapDocumentPointToSourcePixel(layer, centre);
  const canvasWindow = computeReachWindow(centre, settings.reachRadiusPx, source.canvasWidth, source.canvasHeight);
  if (!seedPixel || !canvasWindow) {
    return null;
  }
  const sourceWindow = computeSourceWindow(layer, canvasWindow) ?? computeFillRegion(layer);
  const windowImage = extractImageWindow(layerImage, sourceWindow);
  const localSeed = { x: seedPixel.x - sourceWindow.x, y: seedPixel.y - sourceWindow.y };
  const wholeWindow = { x: 0, y: 0, width: sourceWindow.width, height: sourceWindow.height };
  const windowMask = computeFillMask(windowImage, wholeWindow, localSeed, { ...settings.fillOptions, contiguous: true });
  if (!settings.includeTransparentPixels) {
    limitMaskByAlpha(windowMask, windowImage.pixels);
  }
  const readWindowValue = (sourceX: number, sourceY: number): number => {
    const localX = sourceX - sourceWindow.x;
    const localY = sourceY - sourceWindow.y;
    const isInside = localX >= 0 && localY >= 0 && localX < sourceWindow.width && localY < sourceWindow.height;
    return isInside ? windowMask[localY * sourceWindow.width + localX]! : 0;
  };
  const canvasCoverage = mapLayerValuesToCanvasWindow(layer, readWindowValue, canvasWindow);
  clearOutsideCircle(canvasCoverage, canvasWindow, centre, settings.reachRadiusPx);
  return createSelectionFromWindow(canvasWindow, canvasCoverage);
}

/**
 * One Quick Select stroke: dabs merge into a canvas-sized buffer as they
 * arrive, so each dab costs only its own window.
 */
export class QuickSelectStroke {
  private readonly strokeCoverage: Uint8Array;
  /** Box (canvas pixels) holding every non-zero value of the stroke, or null while empty. */
  private strokeBounds: Rect | null = null;

  /**
   * @param source - Layer pixels and canvas size (read when the stroke started).
   * @param settings - Stroke settings.
   */
  constructor(
    private readonly source: QuickSelectSource,
    private readonly settings: QuickSelectSettings,
  ) {
    this.strokeCoverage = new Uint8Array(source.canvasWidth * source.canvasHeight);
  }

  /**
   * Grows a dab and merges it into the stroke, filling seams up to Close gaps wide.
   * @param centre - Dab centre in canvas pixels.
   * @returns True when the stroke changed.
   */
  addDab(centre: Point): boolean {
    const dabPiece = computeQuickSelectDab(this.source, centre, this.settings);
    if (!dabPiece) {
      return false;
    }
    // A seam pixel can sit up to one gap past the dab, its partner up to one gap further.
    const neighbourhood = this.clipToCanvas(expandRect(dabPiece.bounds, this.settings.closeGapsPx * 2));
    const strokeNearby = createSelectionFromWindow(neighbourhood, this.readStrokeWindow(neighbourhood));
    const merged = combineSelections(strokeNearby, dabPiece, "add");
    const bridged = bridgeSelectionGaps(
      merged,
      strokeNearby,
      dabPiece,
      this.settings.closeGapsPx,
      this.source.canvasWidth,
      this.source.canvasHeight,
    );
    return bridged ? this.writeMax(bridged) : false;
  }

  /** @returns The stroke so far as a selection piece, or null while it holds nothing. */
  getPiece(): SelectionMask | null {
    return this.strokeBounds ? createSelectionFromWindow(this.strokeBounds, this.readStrokeWindow(this.strokeBounds)) : null;
  }

  /** @returns A copy of the stroke buffer over a box. */
  private readStrokeWindow(box: Rect): Uint8Array {
    const windowCoverage = new Uint8Array(box.width * box.height);
    for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
      const rowStart = (box.y + rowIndex) * this.source.canvasWidth + box.x;
      windowCoverage.set(this.strokeCoverage.subarray(rowStart, rowStart + box.width), rowIndex * box.width);
    }
    return windowCoverage;
  }

  /**
   * Raises the stroke buffer to a piece's values (never lowers it).
   * @returns True when any value rose.
   */
  private writeMax(piece: SelectionMask): boolean {
    const { bounds, coverage } = piece;
    let hasChanged = false;
    for (let rowIndex = 0; rowIndex < bounds.height; rowIndex += 1) {
      const rowStart = (bounds.y + rowIndex) * this.source.canvasWidth + bounds.x;
      for (let columnIndex = 0; columnIndex < bounds.width; columnIndex += 1) {
        const value = coverage[rowIndex * bounds.width + columnIndex]!;
        if (value > this.strokeCoverage[rowStart + columnIndex]!) {
          this.strokeCoverage[rowStart + columnIndex] = value;
          hasChanged = true;
        }
      }
    }
    if (hasChanged) {
      this.strokeBounds = this.strokeBounds ? unionRect(this.strokeBounds, bounds) : bounds;
    }
    return hasChanged;
  }

  private clipToCanvas(rect: Rect): Rect {
    return intersectRect(rect, { x: 0, y: 0, width: this.source.canvasWidth, height: this.source.canvasHeight }) ?? { x: 0, y: 0, width: 0, height: 0 };
  }
}

/**
 * @returns The whole-pixel square around the reach circle, clipped to the canvas, or null when it misses the canvas.
 */
function computeReachWindow(centre: Point, reachRadiusPx: number, canvasWidth: number, canvasHeight: number): Rect | null {
  const radius = Math.max(0.5, reachRadiusPx);
  const left = Math.floor(centre.x - radius);
  const top = Math.floor(centre.y - radius);
  const square = { x: left, y: top, width: Math.ceil(centre.x + radius) - left, height: Math.ceil(centre.y + radius) - top };
  return intersectRect(square, { x: 0, y: 0, width: canvasWidth, height: canvasHeight });
}

/**
 * The layer pixels a canvas window can show: the box around its four
 * corners mapped into the layer, clipped to the layer's crop.
 * @returns Integer rectangle in source pixels, or null when the mapping fails (the caller then uses the whole crop).
 */
function computeSourceWindow(layer: ImageLayer, canvasWindow: Rect): Rect | null {
  const unitToCanvas = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  const canvasToUnit = unitToCanvas ? invertMatrix3(unitToCanvas) : null;
  if (!canvasToUnit) {
    return null;
  }
  const corners: Point[] = [
    { x: canvasWindow.x, y: canvasWindow.y },
    { x: canvasWindow.x + canvasWindow.width, y: canvasWindow.y },
    { x: canvasWindow.x, y: canvasWindow.y + canvasWindow.height },
    { x: canvasWindow.x + canvasWindow.width, y: canvasWindow.y + canvasWindow.height },
  ];
  const crop = layer.sourceCrop;
  const sourceCorners: Point[] = [];
  for (const corner of corners) {
    const unitPoint = applyMatrixToPoint(canvasToUnit, corner);
    if (!unitPoint) {
      return null;
    }
    sourceCorners.push({ x: crop.x + unitPoint.x * crop.width, y: crop.y + unitPoint.y * crop.height });
  }
  const left = Math.floor(Math.min(...sourceCorners.map((point) => point.x))) - 1;
  const top = Math.floor(Math.min(...sourceCorners.map((point) => point.y))) - 1;
  const right = Math.ceil(Math.max(...sourceCorners.map((point) => point.x))) + 1;
  const bottom = Math.ceil(Math.max(...sourceCorners.map((point) => point.y))) + 1;
  return intersectRect({ x: left, y: top, width: right - left, height: bottom - top }, computeFillRegion(layer));
}

/** @returns A copy of one rectangle of an image, as an image of its own. */
function extractImageWindow(image: RgbaImage, window: Rect): RgbaImage {
  const pixels = new Uint8Array(window.width * window.height * 4);
  for (let rowIndex = 0; rowIndex < window.height; rowIndex += 1) {
    const sourceStart = ((window.y + rowIndex) * image.width + window.x) * 4;
    pixels.set(image.pixels.subarray(sourceStart, sourceStart + window.width * 4), rowIndex * window.width * 4);
  }
  return { width: window.width, height: window.height, pixels };
}

/** Zeroes every window pixel whose centre lies farther than the radius from the centre point. */
function clearOutsideCircle(coverage: Uint8Array, window: Rect, centre: Point, radius: number): void {
  const radiusSquared = radius * radius;
  for (let rowIndex = 0; rowIndex < window.height; rowIndex += 1) {
    const offsetY = window.y + rowIndex + 0.5 - centre.y;
    for (let columnIndex = 0; columnIndex < window.width; columnIndex += 1) {
      const offsetX = window.x + columnIndex + 0.5 - centre.x;
      if (offsetX * offsetX + offsetY * offsetY > radiusSquared) {
        coverage[rowIndex * window.width + columnIndex] = 0;
      }
    }
  }
}

