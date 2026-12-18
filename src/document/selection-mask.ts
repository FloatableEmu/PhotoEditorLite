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
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  expandRect,
  getQuadBounds,
  intersectRect,
  invertMatrix3,
  unionRect,
  type Point,
  type Rect,
} from "./geometry";
import type { ImageLayer } from "./document-model";
import { computeFillCoverage, type FillCoverage } from "./flood-fill";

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

/** Widest gap "Close gaps" offers, in canvas pixels. */
export const MAX_BRIDGE_GAP_PX = 10;

/** Coverage at or above which a pixel counts as inside an area when looking for gaps. */
const BRIDGE_INSIDE_THRESHOLD = 128;

/** The four lines through a pixel: horizontal, vertical and both diagonals. */
const BRIDGE_DIRECTIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

/**
 * "Close gaps" for Add: fully selects the pixels in a thin gap between the
 * area that was already selected and the newly added piece, so two areas
 * a pixel or two apart (the anti-aliased border between two wand clicks)
 * become one. A pixel is bridged when, along one line through it
 * (horizontal, vertical or diagonal), the old selection lies on one side
 * and the new piece on the other, with at most maxGapPx unselected pixels
 * between them. Gaps inside the old selection or inside the piece are left
 * alone, and the pixel beside the end of a gap is not bridged (old and new
 * are not on opposite sides of it), so corners stay square.
 * @param combined - Result of combineSelections(previous, piece, "add").
 * @param previous - Selection before the add.
 * @param piece - What was added.
 * @param maxGapPx - Widest gap to close, 0 = off.
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns The selection with the gaps filled (the same object when nothing changed).
 */
export function bridgeSelectionGaps(
  combined: SelectionMask | null,
  previous: SelectionMask | null,
  piece: SelectionMask | null,
  maxGapPx: number,
  canvasWidth: number,
  canvasHeight: number,
): SelectionMask | null {
  const gapLimit = Math.min(MAX_BRIDGE_GAP_PX, Math.max(0, Math.floor(maxGapPx)));
  if (!combined || !previous || !piece || gapLimit === 0) {
    return combined;
  }
  // Only pixels within the gap width of both areas can be bridged.
  const nearPrevious = expandRect(previous.bounds, gapLimit);
  const nearPiece = expandRect(piece.bounds, gapLimit);
  const searchBox = intersectRect(intersectRect(nearPrevious, nearPiece) ?? EMPTY_RECT, { x: 0, y: 0, width: canvasWidth, height: canvasHeight });
  if (!searchBox) {
    return combined;
  }
  const isInside = (selection: SelectionMask, pixelX: number, pixelY: number): boolean =>
    readSelectionValue(selection, pixelX, pixelY) >= BRIDGE_INSIDE_THRESHOLD;
  /** Steps (1..gapLimit) to the first pixel of the area along a direction, or 0 when there is none in reach. */
  const stepsToArea = (selection: SelectionMask, pixelX: number, pixelY: number, stepX: number, stepY: number): number => {
    for (let stepCount = 1; stepCount <= gapLimit; stepCount += 1) {
      if (isInside(selection, pixelX + stepX * stepCount, pixelY + stepY * stepCount)) {
        return stepCount;
      }
    }
    return 0;
  };
  /** True when old and new lie on opposite sides along one line, with at most gapLimit pixels between. */
  const isInGap = (pixelX: number, pixelY: number): boolean =>
    BRIDGE_DIRECTIONS.some(([stepX, stepY]) => {
      for (const [first, second] of [[previous, piece], [piece, previous]] as const) {
        const forwardSteps = stepsToArea(first, pixelX, pixelY, stepX, stepY);
        const backwardSteps = forwardSteps ? stepsToArea(second, pixelX, pixelY, -stepX, -stepY) : 0;
        // The pixels strictly between the two areas form the gap.
        if (backwardSteps && forwardSteps + backwardSteps - 1 <= gapLimit) {
          return true;
        }
      }
      return false;
    });
  const bridgedPixels: Point[] = [];
  for (let pixelY = searchBox.y; pixelY < searchBox.y + searchBox.height; pixelY += 1) {
    for (let pixelX = searchBox.x; pixelX < searchBox.x + searchBox.width; pixelX += 1) {
      if (readSelectionValue(combined, pixelX, pixelY) < FULLY_SELECTED && isInGap(pixelX, pixelY)) {
        bridgedPixels.push({ x: pixelX, y: pixelY });
      }
    }
  }
  if (bridgedPixels.length === 0) {
    return combined;
  }
  return writeFullySelectedPixels(combined, bridgedPixels);
}

/** Copies a selection, grown to hold the given pixels, with those pixels fully selected. */
function writeFullySelectedPixels(selection: SelectionMask, pixels: readonly Point[]): SelectionMask {
  const pixelBounds = pixels.reduce<Rect>(
    (bounds, pixel) => unionRect(bounds, { x: pixel.x, y: pixel.y, width: 1, height: 1 }),
    selection.bounds,
  );
  const coverage = new Uint8Array(pixelBounds.width * pixelBounds.height);
  for (let rowIndex = 0; rowIndex < selection.bounds.height; rowIndex += 1) {
    const sourceStart = rowIndex * selection.bounds.width;
    const targetStart = (selection.bounds.y - pixelBounds.y + rowIndex) * pixelBounds.width + (selection.bounds.x - pixelBounds.x);
    coverage.set(selection.coverage.subarray(sourceStart, sourceStart + selection.bounds.width), targetStart);
  }
  for (const pixel of pixels) {
    coverage[(pixel.y - pixelBounds.y) * pixelBounds.width + (pixel.x - pixelBounds.x)] = FULLY_SELECTED;
  }
  return { bounds: pixelBounds, coverage };
}

/** A rectangle that overlaps nothing. */
const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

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
  const canvasWindow = { x: 0, y: 0, width: canvasWidth, height: canvasHeight };
  return mapLayerValuesToCanvasWindow(layer, (sourceX, sourceY) => sourceMask[sourceY * layer.sourceWidth + sourceX]!, canvasWindow);
}

/**
 * Projects layer values onto one window of the canvas, the same way as
 * mapLayerMaskToCanvas but touching only that window, so a per-dab tool
 * (Quick Select) stays cheap on a large canvas.
 * @param layer - Layer the values belong to.
 * @param readSourceValue - Value (0..255) of a layer pixel inside the layer image.
 * @param canvasWindow - Integer rectangle in canvas pixels (already clipped to the canvas).
 * @returns canvasWindow.width * canvasWindow.height bytes (0 outside the layer).
 */
export function mapLayerValuesToCanvasWindow(
  layer: ImageLayer,
  readSourceValue: (sourceX: number, sourceY: number) => number,
  canvasWindow: Rect,
): Uint8Array {
  const windowMask = new Uint8Array(canvasWindow.width * canvasWindow.height);
  const unitToCanvas = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  const canvasToUnit = unitToCanvas ? invertMatrix3(unitToCanvas) : null;
  if (!canvasToUnit) {
    return windowMask;
  }
  const layerBounds = getQuadBounds(layer.cornerQuad);
  const crop = layer.sourceCrop;
  // Only canvas pixels that are both in the window and under the layer.
  const firstColumn = Math.max(canvasWindow.x, Math.floor(layerBounds.x));
  const lastColumn = Math.min(canvasWindow.x + canvasWindow.width - 1, Math.ceil(layerBounds.x + layerBounds.width));
  const firstRow = Math.max(canvasWindow.y, Math.floor(layerBounds.y));
  const lastRow = Math.min(canvasWindow.y + canvasWindow.height - 1, Math.ceil(layerBounds.y + layerBounds.height));
  for (let pixelY = firstRow; pixelY <= lastRow; pixelY += 1) {
    for (let pixelX = firstColumn; pixelX <= lastColumn; pixelX += 1) {
      const unitPoint = applyMatrixToPoint(canvasToUnit, { x: pixelX + 0.5, y: pixelY + 0.5 });
      if (!unitPoint || unitPoint.x < 0 || unitPoint.y < 0 || unitPoint.x >= 1 || unitPoint.y >= 1) {
        continue;
      }
      const sourceX = Math.floor(crop.x + unitPoint.x * crop.width);
      const sourceY = Math.floor(crop.y + unitPoint.y * crop.height);
      if (sourceX >= 0 && sourceY >= 0 && sourceX < layer.sourceWidth && sourceY < layer.sourceHeight) {
        windowMask[(pixelY - canvasWindow.y) * canvasWindow.width + (pixelX - canvasWindow.x)] = readSourceValue(sourceX, sourceY);
      }
    }
  }
  return windowMask;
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
 * Turns the coverage of one canvas window into a selection, trimmed to its non-zero box.
 * @param window - Integer rectangle in canvas pixels, inside the canvas.
 * @param coverage - window.width * window.height bytes (kept when already tight).
 * @returns The selection, or null when nothing is selected.
 */
export function createSelectionFromWindow(window: Rect, coverage: Uint8Array): SelectionMask | null {
  return trimSelection(window, coverage);
}

/**
 * Feathers a selection: blurs its edge over about the radius (the same blur
 * the other selection tools use), letting it spread past its box but never
 * past the canvas.
 * @param selection - Selection to soften (null = nothing).
 * @param featherRadius - Softness in pixels (0 = unchanged).
 * @param canvasWidth - Canvas width in pixels.
 * @param canvasHeight - Canvas height in pixels.
 * @returns The feathered selection (the same object when the radius is 0).
 */
export function featherSelection(selection: SelectionMask | null, featherRadius: number, canvasWidth: number, canvasHeight: number): SelectionMask | null {
  if (!selection || featherRadius <= 0) {
    return selection;
  }
  // computeFillCoverage spreads at most 2 x ceil(radius / 2) pixels: leave that much room.
  const spread = Math.ceil(featherRadius / 2) * 2;
  const room = intersectRect(expandRect(selection.bounds, spread), { x: 0, y: 0, width: canvasWidth, height: canvasHeight });
  if (!room) {
    return null;
  }
  const roomMask = new Uint8Array(room.width * room.height);
  for (let rowIndex = 0; rowIndex < selection.bounds.height; rowIndex += 1) {
    const sourceStart = rowIndex * selection.bounds.width;
    const targetStart = (selection.bounds.y - room.y + rowIndex) * room.width + (selection.bounds.x - room.x);
    roomMask.set(selection.coverage.subarray(sourceStart, sourceStart + selection.bounds.width), targetStart);
  }
  const coverage = computeFillCoverage(roomMask, room.width, { x: 0, y: 0, width: room.width, height: room.height }, featherRadius);
  if (!coverage) {
    return null;
  }
  const canvasBox = { ...coverage.box, x: coverage.box.x + room.x, y: coverage.box.y + room.y };
  return createSelectionFromCoverage({ box: canvasBox, values: coverage.values });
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

/**
 * Builds a selection over a box from a per-pixel rule applied to two
 * selections. The current selection is copied in a row at a time, and the
 * rule runs only where the piece lies, so Quick Select can re-merge a large
 * selection on every frame. Outside the piece the rule must keep the current
 * value (combinePixel(value, 0) === value), which holds for add and subtract;
 * intersect passes a box that lies inside the piece.
 */
function combineOverBox(
  box: Rect,
  current: SelectionMask,
  piece: SelectionMask,
  combinePixel: (currentValue: number, pieceValue: number) => number,
): SelectionMask | null {
  const coverage = new Uint8Array(box.width * box.height);
  for (let rowIndex = 0; rowIndex < box.height; rowIndex += 1) {
    copySelectionRow(current, box.x, box.y + rowIndex, coverage.subarray(rowIndex * box.width, (rowIndex + 1) * box.width));
  }
  const pieceArea = intersectRect(box, piece.bounds);
  if (pieceArea) {
    for (let pixelY = pieceArea.y; pixelY < pieceArea.y + pieceArea.height; pixelY += 1) {
      const targetStart = (pixelY - box.y) * box.width - box.x;
      const pieceStart = (pixelY - piece.bounds.y) * piece.bounds.width - piece.bounds.x;
      for (let pixelX = pieceArea.x; pixelX < pieceArea.x + pieceArea.width; pixelX += 1) {
        coverage[targetStart + pixelX] = combinePixel(coverage[targetStart + pixelX]!, piece.coverage[pieceStart + pixelX]!);
      }
    }
  }
  return trimSelection(box, coverage);
}

/**
 * Copies one canvas row of a selection, starting at a column, into a
 * buffer (0 wherever the selection holds nothing).
 * @param selection - Selection to read.
 * @param left - Canvas column of the buffer's first value.
 * @param pixelY - Canvas row.
 * @param targetRow - Buffer to fill; its length is the number of columns read.
 */
function copySelectionRow(selection: SelectionMask, left: number, pixelY: number, targetRow: Uint8Array): void {
  targetRow.fill(0);
  const { bounds } = selection;
  const localY = pixelY - bounds.y;
  if (localY < 0 || localY >= bounds.height) {
    return;
  }
  const firstColumn = Math.max(left, bounds.x);
  const endColumn = Math.min(left + targetRow.length, bounds.x + bounds.width);
  if (endColumn <= firstColumn) {
    return;
  }
  const sourceStart = localY * bounds.width + (firstColumn - bounds.x);
  targetRow.set(selection.coverage.subarray(sourceStart, sourceStart + (endColumn - firstColumn)), firstColumn - left);
}

