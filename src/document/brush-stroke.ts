/**
 * The stroke engine behind Paint Brush (B), Draw (N) and Eraser (E).
 *
 * A stroke works on one layer's own pixels. Dabs are round on the canvas:
 * every layer pixel's centre is mapped through the layer's quad and its
 * distance to the dab centre is measured in canvas pixels, so a brush on a
 * rotated, scaled or distorted layer still paints a round dot on screen.
 *
 * Per layer pixel the stroke keeps a strength 0..1. Each dab adds
 * (dab strength x flow) of what is still missing, so strength builds up
 * towards 1 where dabs overlap but never past it. The pixel is then painted
 * (or erased) with alpha = strength x opacity x selection, so Opacity is the
 * most one stroke can add, as in Photoshop. Painting stops at the layer's
 * crop window ("clipped at the layer edge") and inside the selection.
 *
 * Pure (no GPU): the caller writes composeRect() results into the texture
 * for the live preview and records an undo patch at the end.
 */
import type { ImageLayer, RgbaColor } from "./document-model";
import { computeFillRegion, type RgbaImage } from "./flood-fill";
import { applyMatrixToPoint, computeUnitSquareToQuadMatrix, invertMatrix3, type Matrix3, type Point, type Rect } from "./geometry";
import { mapSelectionToLayer, type SelectionMask } from "./selection-mask";
import { computeDabStrength } from "./selection-shapes";

export { DabSpacer } from "./selection-shapes";

/** What a stroke does to the pixels it covers. */
export type StrokeKind = "paint" | "draw" | "erase";

/** Settings read from the options bar when a stroke starts. */
export interface StrokeSettings {
  readonly kind: StrokeKind;
  /** Brush diameter in canvas pixels. */
  readonly diameterPx: number;
  /** 0 (soft) .. 1 (hard). Draw ignores it: it is always hard and pixel exact. */
  readonly hardness: number;
  /** 0..1: the most one stroke can add. */
  readonly opacity: number;
  /** 0..1: how much each dab adds. */
  readonly flow: number;
  /** Distance between dabs in canvas pixels. */
  readonly spacingPx: number;
  /** Paint colour (ignored by the Eraser). */
  readonly color: RgbaColor;
}

/** Largest stroke strength value (Uint16 storage keeps low flow smooth). */
const FULL_STRENGTH = 65535;

/** Selection value of a fully selected pixel. */
const FULLY_SELECTED = 255;

/**
 * Draw (N) is pixel exact: an odd size centres the dab on a pixel centre and
 * an even size on a pixel corner, so a 1 px pencil colours exactly one pixel.
 * @param point - Pointer position in canvas pixels.
 * @param diameterPx - Brush size.
 * @returns The snapped dab centre.
 */
export function snapDrawCentre(point: Point, diameterPx: number): Point {
  const isOddSize = Math.round(diameterPx) % 2 === 1;
  const snap = (value: number): number => (isOddSize ? Math.floor(value) + 0.5 : Math.round(value));
  return { x: snap(point.x), y: snap(point.y) };
}

/** One stroke on one layer, from the first dab to the release. */
export class LayerStroke {
  private readonly strength: Uint16Array;
  private readonly selectionInLayer: Uint8Array | null;
  private readonly unitToCanvas: Matrix3 | null;
  private readonly canvasToUnit: Matrix3 | null;
  private readonly region: Rect;
  private changedRect: Rect | null = null;

  /**
   * @param layer - Layer being painted (an image layer with its own pixels).
   * @param original - The layer's pixels when the stroke began (not changed).
   * @param settings - Brush settings for the whole stroke.
   * @param selection - Current selection, or null to paint anywhere.
   * @param canvasWidth - Canvas width in pixels.
   * @param canvasHeight - Canvas height in pixels.
   */
  constructor(
    private readonly layer: ImageLayer,
    private readonly original: RgbaImage,
    private readonly settings: StrokeSettings,
    selection: SelectionMask | null,
    canvasWidth: number,
    canvasHeight: number,
  ) {
    this.strength = new Uint16Array(original.width * original.height);
    this.selectionInLayer = selection ? mapSelectionToLayer(layer, selection, canvasWidth, canvasHeight) : null;
    this.unitToCanvas = computeUnitSquareToQuadMatrix(layer.cornerQuad);
    this.canvasToUnit = this.unitToCanvas ? invertMatrix3(this.unitToCanvas) : null;
    this.region = computeFillRegion(layer);
  }

  /** @returns Every layer pixel this stroke has touched so far, or null. */
  getChangedRect(): Rect | null {
    return this.changedRect;
  }

  /**
   * Stamps dabs into the stroke.
   * @param dabCentres - Dab centres in canvas pixels.
   * @returns The layer rectangle these dabs touched, or null when they missed the layer.
   */
  stampDabs(dabCentres: readonly Point[]): Rect | null {
    let touched: Rect | null = null;
    for (const rawCentre of dabCentres) {
      const centre = this.settings.kind === "draw" ? snapDrawCentre(rawCentre, this.settings.diameterPx) : rawCentre;
      const dabRect = this.stampOneDab(centre);
      touched = dabRect ? unionRects(touched, dabRect) : touched;
    }
    if (touched) {
      this.changedRect = unionRects(this.changedRect, touched);
    }
    return touched;
  }

  /**
   * The layer's pixels inside a rectangle with the stroke applied, ready to
   * write into the texture.
   * @param rect - Rectangle in layer pixels.
   * @returns rect.width * rect.height * 4 straight-alpha bytes.
   */
  composeRect(rect: Rect): Uint8Array {
    const output = new Uint8Array(rect.width * rect.height * 4);
    const { kind, opacity, color } = this.settings;
    for (let rowIndex = 0; rowIndex < rect.height; rowIndex += 1) {
      for (let columnIndex = 0; columnIndex < rect.width; columnIndex += 1) {
        const pixelIndex = (rect.y + rowIndex) * this.original.width + rect.x + columnIndex;
        const sourceByte = pixelIndex * 4;
        const targetByte = (rowIndex * rect.width + columnIndex) * 4;
        const selectionFactor = this.selectionInLayer ? this.selectionInLayer[pixelIndex]! / FULLY_SELECTED : 1;
        const strokeAlpha = (this.strength[pixelIndex]! / FULL_STRENGTH) * opacity * selectionFactor;
        if (kind === "erase") {
          writeErasedPixel(this.original.pixels, sourceByte, strokeAlpha, output, targetByte);
        } else {
          writePaintedPixel(this.original.pixels, sourceByte, strokeAlpha, color, output, targetByte);
        }
      }
    }
    return output;
  }

  /**
   * Adds one dab to the strength buffer.
   * @param centre - Dab centre in canvas pixels.
   * @returns The layer rectangle it touched, or null.
   */
  private stampOneDab(centre: Point): Rect | null {
    const { diameterPx, hardness, flow, kind } = this.settings;
    const radius = Math.max(0.5, diameterPx / 2);
    const sourceRect = this.findSourceRectAround(centre, radius + 1);
    if (!sourceRect || !this.unitToCanvas) {
      return null;
    }
    const crop = this.layer.sourceCrop;
    for (let sourceY = sourceRect.y; sourceY < sourceRect.y + sourceRect.height; sourceY += 1) {
      for (let sourceX = sourceRect.x; sourceX < sourceRect.x + sourceRect.width; sourceX += 1) {
        const canvasPoint = applyMatrixToPoint(this.unitToCanvas, {
          x: (sourceX + 0.5 - crop.x) / crop.width,
          y: (sourceY + 0.5 - crop.y) / crop.height,
        });
        if (!canvasPoint) {
          continue;
        }
        const distance = Math.hypot(canvasPoint.x - centre.x, canvasPoint.y - centre.y);
        // Draw: a pixel is in or out by its centre (tiny tolerance for rounding), no soft rim.
        const dabStrength = kind === "draw" ? (distance <= radius + 1e-6 ? 1 : 0) : computeDabStrength(distance, radius, hardness);
        if (dabStrength <= 0) {
          continue;
        }
        const pixelIndex = sourceY * this.original.width + sourceX;
        const current = this.strength[pixelIndex]!;
        const added = (FULL_STRENGTH - current) * dabStrength * flow;
        this.strength[pixelIndex] = Math.min(FULL_STRENGTH, Math.round(current + added));
      }
    }
    return sourceRect;
  }

  /**
   * @param centre - Point in canvas pixels.
   * @param reach - Distance around it in canvas pixels.
   * @returns The layer pixels whose centres may lie within reach, limited to the layer's crop window.
   */
  private findSourceRectAround(centre: Point, reach: number): Rect | null {
    if (!this.canvasToUnit) {
      return null;
    }
    const crop = this.layer.sourceCrop;
    const cornerOffsets: readonly (readonly [number, number])[] = [
      [-reach, -reach],
      [reach, -reach],
      [reach, reach],
      [-reach, reach],
    ];
    const sourceCorners: Point[] = [];
    for (const [offsetX, offsetY] of cornerOffsets) {
      const unitPoint = applyMatrixToPoint(this.canvasToUnit, { x: centre.x + offsetX, y: centre.y + offsetY });
      if (!unitPoint) {
        return null;
      }
      sourceCorners.push({ x: crop.x + unitPoint.x * crop.width, y: crop.y + unitPoint.y * crop.height });
    }
    const left = Math.max(this.region.x, Math.floor(Math.min(...sourceCorners.map((corner) => corner.x))));
    const top = Math.max(this.region.y, Math.floor(Math.min(...sourceCorners.map((corner) => corner.y))));
    const right = Math.min(this.region.x + this.region.width, Math.ceil(Math.max(...sourceCorners.map((corner) => corner.x))));
    const bottom = Math.min(this.region.y + this.region.height, Math.ceil(Math.max(...sourceCorners.map((corner) => corner.y))));
    return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
  }
}

/**
 * Paints a colour over a straight-alpha pixel ("over" compositing).
 * @param pixels - Original layer pixels.
 * @param sourceByte - Offset of the pixel in pixels.
 * @param paintAlpha - 0..1 strength of the paint here.
 * @param color - Paint colour (its own alpha scales the paint too).
 * @param output - Buffer to write to.
 * @param targetByte - Offset in output.
 */
function writePaintedPixel(pixels: Uint8Array, sourceByte: number, paintAlpha: number, color: RgbaColor, output: Uint8Array, targetByte: number): void {
  const originalAlpha = pixels[sourceByte + 3]! / 255;
  const topAlpha = paintAlpha * (color.alpha / 255);
  const resultAlpha = topAlpha + originalAlpha * (1 - topAlpha);
  if (topAlpha <= 0 || resultAlpha <= 0) {
    output.set(pixels.subarray(sourceByte, sourceByte + 4), targetByte);
    return;
  }
  const paintChannels = [color.red, color.green, color.blue];
  for (let channelIndex = 0; channelIndex < 3; channelIndex += 1) {
    const blended = paintChannels[channelIndex]! * topAlpha + pixels[sourceByte + channelIndex]! * originalAlpha * (1 - topAlpha);
    output[targetByte + channelIndex] = Math.round(blended / resultAlpha);
  }
  output[targetByte + 3] = Math.round(resultAlpha * 255);
}

/**
 * Removes alpha from a straight-alpha pixel; its colour stays.
 * @param pixels - Original layer pixels.
 * @param sourceByte - Offset of the pixel in pixels.
 * @param eraseAlpha - 0..1 strength of the eraser here.
 * @param output - Buffer to write to.
 * @param targetByte - Offset in output.
 */
function writeErasedPixel(pixels: Uint8Array, sourceByte: number, eraseAlpha: number, output: Uint8Array, targetByte: number): void {
  output.set(pixels.subarray(sourceByte, sourceByte + 3), targetByte);
  output[targetByte + 3] = Math.round(pixels[sourceByte + 3]! * (1 - eraseAlpha));
}

/** @returns The smallest rectangle holding both (either may be null). */
function unionRects(first: Rect | null, second: Rect): Rect {
  if (!first) {
    return second;
  }
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}
