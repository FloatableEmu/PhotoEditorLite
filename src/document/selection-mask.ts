/**
 * The selection: one soft mask over the canvas, in document pixels.
 *
 * Only the box around the selected area is stored, so a small selection on
 * a large canvas stays small. Masks are immutable: every change makes a new
 * one, so undo snapshots can share them by reference.
 *
 * Every selection tool builds a "piece" (a mask of what the gesture picked)
 * and merges it with the current selection through combineSelections, so
 * New / Add / Subtract / Intersect work the same for every tool.
 *
 * Pure functions, unit tested without a GPU.
 */
import { applyMatrixToPoint, computeUnitSquareToQuadMatrix, getQuadBounds, invertMatrix3, type Rect } from "./geometry";
import type { ImageLayer } from "./document-model";
import type { FillCoverage } from "./flood-fill";

/** A soft selection over the canvas. */
export interface SelectionMask {
  /** Integer box in document pixels, inside the canvas, holding every non-zero value. */
  readonly bounds: Rect;
  /** bounds.width * bounds.height bytes, rows top to bottom. 0 = not selected, 255 = fully selected. */
  readonly coverage: Uint8Array;
}

/** How a new piece of selection merges with the current one. */
export type SelectionCombineMode = "replace" | "add" | "subtract" | "intersect";

/** Coverage of a fully selected pixel. */
export const FULLY_SELECTED = 255;

/**
 * Picks the combine mode from the modifier keys held during a selection
 * gesture, which override the options-bar choice like in Photoshop:
 * Shift adds, Alt subtracts, Shift+Alt intersects.
 * @param optionsMode - Mode chosen in the options bar.
 * @param isShiftHeld - Shift key state.
 * @param isAltHeld - Alt key state.
 * @returns The mode to use.
 */
export function resolveCombineMode(optionsMode: SelectionCombineMode, isShiftHeld: boolean, isAltHeld: boolean): SelectionCombineMode {
  if (isShiftHeld && isAltHeld) {
    return "intersect";
  }
  if (isShiftHeld) {
    return "add";
  }
  return isAltHeld ? "subtract" : optionsMode;
}

/**
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns A selection of the whole canvas.
 */
export function createFullCanvasSelection(canvasWidth: number, canvasHeight: number): SelectionMask {
  const coverage = new Uint8Array(canvasWidth * canvasHeight).fill(FULLY_SELECTED);
  return { bounds: { x: 0, y: 0, width: canvasWidth, height: canvasHeight }, coverage };
}

/**
 * Turns a canvas-sized mask into a selection, trimmed to its non-zero box.
 * @param canvasMask - canvasWidth * canvasHeight bytes.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns The selection, or null when nothing is selected.
 */
export function createSelectionFromCanvasMask(canvasMask: Uint8Array, canvasWidth: number, canvasHeight: number): SelectionMask | null {
  return trimSelection({ x: 0, y: 0, width: canvasWidth, height: canvasHeight }, canvasMask);
}

/**
 * Turns soft coverage (0..1 per pixel, as feathering produces) into a selection.
 * @param coverage - Coverage in canvas pixels.
 * @returns The selection, or null when nothing is selected.
 */
export function createSelectionFromCoverage(coverage: FillCoverage): SelectionMask | null {
  const bytes = new Uint8Array(coverage.values.length);
  for (let valueIndex = 0; valueIndex < bytes.length; valueIndex += 1) {
    bytes[valueIndex] = Math.round(Math.min(1, Math.max(0, coverage.values[valueIndex]!)) * FULLY_SELECTED);
  }
  return trimSelection(coverage.box, bytes);
}

/**
 * @param selection - Selection to read (null = nothing selected).
 * @param pixelX - Canvas column.
 * @param pixelY - Canvas row.
 * @returns Coverage 0..255 of that pixel.
 */
export function readSelectionValue(selection: SelectionMask | null, pixelX: number, pixelY: number): number {
  if (!selection) {
    return 0;
  }
  const { bounds } = selection;
  const localX = pixelX - bounds.x;
  const localY = pixelY - bounds.y;
  if (localX < 0 || localY < 0 || localX >= bounds.width || localY >= bounds.height) {
    return 0;
  }
  return selection.coverage[localY * bounds.width + localX]!;
}

/**
 * Merges a new piece into the current selection.
 * - replace: the piece alone
 * - add: the stronger of the two per pixel
 * - subtract: the current selection, weakened by the piece (soft pieces subtract partly)
 * - intersect: the weaker of the two per pixel
 * @param current - Current selection (null = nothing selected).
 * @param piece - What the gesture picked (null = nothing).
 * @param mode - How to merge.
 * @returns The new selection, or null when nothing is left selected.
 */
export function combineSelections(current: SelectionMask | null, piece: SelectionMask | null, mode: SelectionCombineMode): SelectionMask | null {
  if (mode === "replace") {
    return piece;
  }
  if (mode === "add") {
    if (!current || !piece) {
      return current ?? piece;
    }
    return combineOverBox(unionRect(current.bounds, piece.bounds), current, piece, Math.max);
  }
  if (!current || !piece) {
    // Subtracting nothing keeps the selection; intersecting with nothing leaves nothing.
    return mode === "subtract" ? current : null;
  }
  if (mode === "subtract") {
    return combineOverBox(current.bounds, current, piece, (currentValue, pieceValue) =>
      Math.round((currentValue * (FULLY_SELECTED - pieceValue)) / FULLY_SELECTED),
    );
  }
  const overlap = intersectRect(current.bounds, piece.bounds);
  return overlap ? combineOverBox(overlap, current, piece, Math.min) : null;
}

/**
 * Inverts the selection over the whole canvas. Nothing selected inverts to
 * everything. An optional limit caps each pixel afterwards, which is how
 * "Include transparent pixels" off keeps transparent pixels unselected.
 * @param selection - Current selection (null = nothing).
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @param canvasLimit - Optional canvas-sized cap per pixel (0..255), e.g. the active layer's alpha.
 * @returns The inverted selection, or null when nothing is left selected.
 */
export function invertSelection(
  selection: SelectionMask | null,
  canvasWidth: number,
  canvasHeight: number,
  canvasLimit: Uint8Array | null = null,
): SelectionMask | null {
  const inverted = new Uint8Array(canvasWidth * canvasHeight);
  for (let pixelY = 0; pixelY < canvasHeight; pixelY += 1) {
    for (let pixelX = 0; pixelX < canvasWidth; pixelX += 1) {
      const pixelIndex = pixelY * canvasWidth + pixelX;
      const invertedValue = FULLY_SELECTED - readSelectionValue(selection, pixelX, pixelY);
      inverted[pixelIndex] = canvasLimit ? Math.min(invertedValue, canvasLimit[pixelIndex]!) : invertedValue;
    }
  }
  return createSelectionFromCanvasMask(inverted, canvasWidth, canvasHeight);
}

/**
 * Moves a selection with the canvas origin and cuts off what falls outside
 * the new canvas (used by canvas crop and Canvas Size).
 * @param selection - Selection to move.
 * @param offsetX - Added to every x.
 * @param offsetY - Added to every y.
 * @param canvasWidth - New canvas width.
 * @param canvasHeight - New canvas height.
 * @returns The moved selection, or null when nothing is left on the canvas.
 */
export function translateAndClipSelection(
  selection: SelectionMask | null,
  offsetX: number,
  offsetY: number,
  canvasWidth: number,
  canvasHeight: number,
): SelectionMask | null {
  if (!selection) {
    return null;
  }
  const moved = { ...selection.bounds, x: selection.bounds.x + offsetX, y: selection.bounds.y + offsetY };
  const visible = intersectRect(moved, { x: 0, y: 0, width: canvasWidth, height: canvasHeight });
  if (!visible) {
    return null;
  }
  const coverage = new Uint8Array(visible.width * visible.height);
  for (let rowIndex = 0; rowIndex < visible.height; rowIndex += 1) {
    const sourceStart = (visible.y - moved.y + rowIndex) * moved.width + (visible.x - moved.x);
    coverage.set(selection.coverage.subarray(sourceStart, sourceStart + visible.width), rowIndex * visible.width);
  }
  return trimSelection(visible, coverage);
}

/**
 * Projects a mask in a layer's own pixels onto the canvas, through the
 * layer's crop and (possibly distorted) placement quad. Each canvas pixel
 * takes the value of the layer pixel under its centre.
 * @param layer - Layer the mask belongs to.
 * @param sourceMask - layer.sourceWidth * layer.sourceHeight bytes.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns canvasWidth * canvasHeight bytes (0 outside the layer).
 */
export function mapLayerMaskToCanvas(layer: ImageLayer, sourceMask: Uint8Array, canvasWidth: number, canvasHeight: number): Uint8Array {
  const canvasMask = new Uint8Array(canvasWidth * canvasHeight);
  const unitToCanvas = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  const canvasToUnit = unitToCanvas ? invertMatrix3(unitToCanvas) : null;
  if (!canvasToUnit) {
    return canvasMask;
  }
  const layerBounds = getQuadBounds(layer.cornerQuad);
  const crop = layer.sourceCrop;
  const firstColumn = Math.max(0, Math.floor(layerBounds.x));
  const lastColumn = Math.min(canvasWidth - 1, Math.ceil(layerBounds.x + layerBounds.width));
  const firstRow = Math.max(0, Math.floor(layerBounds.y));
  const lastRow = Math.min(canvasHeight - 1, Math.ceil(layerBounds.y + layerBounds.height));
  for (let pixelY = firstRow; pixelY <= lastRow; pixelY += 1) {
    for (let pixelX = firstColumn; pixelX <= lastColumn; pixelX += 1) {
      const unitPoint = applyMatrixToPoint(canvasToUnit, { x: pixelX + 0.5, y: pixelY + 0.5 });
      if (!unitPoint || unitPoint.x < 0 || unitPoint.y < 0 || unitPoint.x >= 1 || unitPoint.y >= 1) {
        continue;
      }
      const sourceX = Math.floor(crop.x + unitPoint.x * crop.width);
      const sourceY = Math.floor(crop.y + unitPoint.y * crop.height);
      if (sourceX >= 0 && sourceY >= 0 && sourceX < layer.sourceWidth && sourceY < layer.sourceHeight) {
        canvasMask[pixelY * canvasWidth + pixelX] = sourceMask[sourceY * layer.sourceWidth + sourceX]!;
      }
    }
  }
  return canvasMask;
}

/**
 * The reverse of mapLayerMaskToCanvas: reads a canvas mask into a layer's
 * own pixels. Each layer pixel inside the crop takes the canvas value under
 * its centre; pixels outside the crop or off the canvas get 0.
 * @param layer - Layer to map into.
 * @param canvasMask - canvasWidth * canvasHeight bytes.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns layer.sourceWidth * layer.sourceHeight bytes.
 */
export function mapCanvasMaskToLayer(layer: ImageLayer, canvasMask: Uint8Array, canvasWidth: number, canvasHeight: number): Uint8Array {
  return sampleCanvasIntoLayer(layer, canvasWidth, canvasHeight, (canvasX, canvasY) => canvasMask[canvasY * canvasWidth + canvasX]!);
}

/**
 * Reads the selection into a layer's own pixels, the same way as
 * mapCanvasMaskToLayer but without building a canvas-sized mask first.
 * Used by every edit that must stay inside the selection (fill, clear,
 * copy and cut).
 * @param layer - Layer to map into.
 * @param selection - Current selection.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns layer.sourceWidth * layer.sourceHeight bytes, 0..255.
 */
export function mapSelectionToLayer(layer: ImageLayer, selection: SelectionMask, canvasWidth: number, canvasHeight: number): Uint8Array {
  return sampleCanvasIntoLayer(layer, canvasWidth, canvasHeight, (canvasX, canvasY) => readSelectionValue(selection, canvasX, canvasY));
}

/**
 * Walks every layer pixel inside the crop, maps its centre onto the canvas
 * through the layer's quad and stores what the sampler returns there.
 * @param layer - Layer to map into.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @param sampleCanvas - Value (0..255) at a canvas pixel that lies on the canvas.
 * @returns layer.sourceWidth * layer.sourceHeight bytes.
 */
function sampleCanvasIntoLayer(
  layer: ImageLayer,
  canvasWidth: number,
  canvasHeight: number,
  sampleCanvas: (canvasX: number, canvasY: number) => number,
): Uint8Array {
  const sourceMask = new Uint8Array(layer.sourceWidth * layer.sourceHeight);
  const unitToCanvas = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  if (!unitToCanvas) {
    return sourceMask;
  }
  const crop = layer.sourceCrop;
  const firstColumn = Math.max(0, Math.floor(crop.x));
  const lastColumn = Math.min(layer.sourceWidth, Math.ceil(crop.x + crop.width)) - 1;
  const firstRow = Math.max(0, Math.floor(crop.y));
  const lastRow = Math.min(layer.sourceHeight, Math.ceil(crop.y + crop.height)) - 1;
  for (let sourceY = firstRow; sourceY <= lastRow; sourceY += 1) {
    for (let sourceX = firstColumn; sourceX <= lastColumn; sourceX += 1) {
      const unitPoint = { x: (sourceX + 0.5 - crop.x) / crop.width, y: (sourceY + 0.5 - crop.y) / crop.height };
      const canvasPoint = applyMatrixToPoint(unitToCanvas, unitPoint);
      if (!canvasPoint) {
        continue;
      }
      const canvasX = Math.floor(canvasPoint.x);
      const canvasY = Math.floor(canvasPoint.y);
      if (canvasX >= 0 && canvasY >= 0 && canvasX < canvasWidth && canvasY < canvasHeight) {
        sourceMask[sourceY * layer.sourceWidth + sourceX] = sampleCanvas(canvasX, canvasY);
      }
    }
  }
  return sourceMask;
}

/**
 * Scales a mask by the alpha of the pixels it covers, so fully transparent
 * pixels drop out and half-transparent ones are half selected
 * ("Include transparent pixels" off).
 * @param mask - One byte per pixel (changed in place).
 * @param rgbaPixels - Straight-alpha RGBA bytes of the same image.
 */
export function limitMaskByAlpha(mask: Uint8Array, rgbaPixels: Uint8Array): void {
  for (let pixelIndex = 0; pixelIndex < mask.length; pixelIndex += 1) {
    const alpha = rgbaPixels[pixelIndex * 4 + 3]!;
    mask[pixelIndex] = Math.round((mask[pixelIndex]! * alpha) / 255);
  }
}

/**
 * @param selection - A selection, or null.
 * @returns Bytes of memory it holds.
 */
export function measureSelectionBytes(selection: SelectionMask | null): number {
  return selection ? selection.coverage.byteLength : 0;
}

/** Shrinks a box of coverage to its non-zero part; null when it is all zero. */
function trimSelection(box: Rect, coverage: Uint8Array): SelectionMask | null {
  let left = box.width;
  let right = -1;
  let top = box.height;
  let bottom = -1;
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    const rowStart = rowIndex * box.width;
    for (let columnIndex = 0; columnIndex < box.width; columnIndex += 1) {
      if (coverage[rowStart + columnIndex]) {
        left = Math.min(left, columnIndex);
        right = Math.max(right, columnIndex);
        top = Math.min(top, rowIndex);
        bottom = rowIndex;
      }
    }
  }
  if (right < 0) {
    return null;
  }
  const isAlreadyTight = left === 0 && top === 0 && right === box.width - 1 && bottom === box.height - 1;
  if (isAlreadyTight) {
    return { bounds: box, coverage };
  }
  const trimmed = { x: box.x + left, y: box.y + top, width: right - left + 1, height: bottom - top + 1 };
  const trimmedCoverage = new Uint8Array(trimmed.width * trimmed.height);
  for (let rowIndex = 0; rowIndex < trimmed.height; rowIndex += 1) {
    const sourceStart = (top + rowIndex) * box.width + left;
    trimmedCoverage.set(coverage.subarray(sourceStart, sourceStart + trimmed.width), rowIndex * trimmed.width);
  }
  return { bounds: trimmed, coverage: trimmedCoverage };
}

/** Builds a selection over a box from a per-pixel rule applied to two selections. */
function combineOverBox(
  box: Rect,
  current: SelectionMask,
  piece: SelectionMask,
  combinePixel: (currentValue: number, pieceValue: number) => number,
): SelectionMask | null {
  const coverage = new Uint8Array(box.width * box.height);
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < box.width; columnIndex += 1) {
      const pixelX = box.x + columnIndex;
      const pixelY = box.y + rowIndex;
      coverage[rowIndex * box.width + columnIndex] = combinePixel(
        readSelectionValue(current, pixelX, pixelY),
        readSelectionValue(piece, pixelX, pixelY),
      );
    }
  }
  return trimSelection(box, coverage);
}

/** @returns The smallest rectangle holding both. */
function unionRect(first: Rect, second: Rect): Rect {
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** @returns The overlap of two rectangles, or null when they do not overlap. */
function intersectRect(first: Rect, second: Rect): Rect | null {
  const left = Math.max(first.x, second.x);
  const top = Math.max(first.y, second.y);
  const right = Math.min(first.x + first.width, second.x + second.width);
  const bottom = Math.min(first.y + first.height, second.y + second.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}
