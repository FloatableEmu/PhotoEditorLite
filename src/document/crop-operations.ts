/**
 * Pure crop operations for the canvas and for individual layers.
 *
 * Both are non-destructive: no pixels are deleted.
 * - Canvas crop changes the document bounds and shifts every layer, so pixels
 *   outside the new bounds still exist and reappear if the canvas grows again.
 * - Layer crop narrows the layer's `sourceCrop` (the part of the source image
 *   it shows) and moves its quad to match. Dragging back out restores pixels,
 *   up to the full source image.
 */
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  invertMatrix3,
  translateQuad,
  type Point,
  type Quad,
  type Rect,
} from "./geometry";
import type { ImageDocument, ImageLayer, LayerId } from "./document-model";
import type { TransformHandle } from "./transform-math";

/** Largest canvas edge the crop tool will create, in pixels. */
export const MAX_CANVAS_EDGE_PX = 16384;

/**
 * Crops (or extends) the canvas to a rectangle in current document pixels.
 * The rectangle's top-left becomes the new origin.
 * @param document - Source document.
 * @param cropRect - New canvas bounds; rounded to whole pixels.
 * @returns Updated document, or the same document when the rect is unchanged.
 */
export function cropCanvasToRect(document: ImageDocument, cropRect: Rect): ImageDocument {
  const roundedRect = roundCanvasRect(cropRect);
  const isUnchanged =
    roundedRect.x === 0 && roundedRect.y === 0 && roundedRect.width === document.widthPx && roundedRect.height === document.heightPx;
  if (isUnchanged) {
    return document;
  }
  return {
    ...document,
    widthPx: roundedRect.width,
    heightPx: roundedRect.height,
    layers: document.layers.map((layer) => ({
      ...layer,
      cornerQuad: translateQuad(layer.cornerQuad, -roundedRect.x, -roundedRect.y),
    })),
  };
}

/**
 * Snaps a canvas crop rectangle to whole pixels within the allowed size.
 * @param cropRect - Rectangle in document pixels (any width/height sign).
 * @returns Normalised rectangle with integer position and size >= 1.
 */
export function roundCanvasRect(cropRect: Rect): Rect {
  const left = Math.round(Math.min(cropRect.x, cropRect.x + cropRect.width));
  const top = Math.round(Math.min(cropRect.y, cropRect.y + cropRect.height));
  const right = Math.round(Math.max(cropRect.x, cropRect.x + cropRect.width));
  const bottom = Math.round(Math.max(cropRect.y, cropRect.y + cropRect.height));
  return {
    x: left,
    y: top,
    width: clampCanvasEdge(right - left),
    height: clampCanvasEdge(bottom - top),
  };
}

/**
 * Moves one edge or corner of a canvas crop rectangle to the pointer.
 * @param startRect - Rectangle when the drag began.
 * @param handle - Corner (0 TL, 1 TR, 2 BR, 3 BL) or edge (0 top, 1 right, 2 bottom, 3 left).
 * @param pointer - Pointer in document pixels.
 * @returns The adjusted rectangle (may be flipped; normalise with roundCanvasRect).
 */
export function resizeCanvasCropRect(startRect: Rect, handle: TransformHandle, pointer: Point): Rect {
  let left = startRect.x;
  let top = startRect.y;
  let right = startRect.x + startRect.width;
  let bottom = startRect.y + startRect.height;
  const { movesLeft, movesRight, movesTop, movesBottom } = getMovedEdges(handle);
  if (movesLeft) left = pointer.x;
  if (movesRight) right = pointer.x;
  if (movesTop) top = pointer.y;
  if (movesBottom) bottom = pointer.y;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** New crop and placement for a layer. */
export interface LayerCropResult {
  readonly sourceCrop: Rect;
  readonly cornerQuad: Quad;
}

/**
 * Crops a layer by dragging one of its edges or corners.
 *
 * The pointer is mapped back through the layer's own homography into its
 * unit square, so cropping follows the layer's rotation, skew and
 * perspective exactly. The edge snaps to whole source pixels and may be
 * dragged outward to restore previously cropped pixels, up to the full image.
 *
 * @param startLayer - Layer as it was when the drag began.
 * @param handle - Corner or edge being dragged.
 * @param pointer - Pointer in document pixels.
 * @returns New crop and quad, or null if the layer's quad is degenerate.
 */
export function cropLayerFromHandle(startLayer: ImageLayer, handle: TransformHandle, pointer: Point): LayerCropResult | null {
  const unitToDocument = computeUnitSquareToQuadMatrix(startLayer.cornerQuad);
  const documentToUnit = unitToDocument ? invertMatrix3(unitToDocument) : null;
  const pointerUnit = documentToUnit ? applyMatrixToPoint(documentToUnit, pointer) : null;
  if (!unitToDocument || !pointerUnit) {
    return null;
  }
  const crop = startLayer.sourceCrop;
  // Pointer position in source pixels (same axes as sourceCrop).
  const pointerSourceX = Math.round(crop.x + pointerUnit.x * crop.width);
  const pointerSourceY = Math.round(crop.y + pointerUnit.y * crop.height);

  let left = crop.x;
  let top = crop.y;
  let right = crop.x + crop.width;
  let bottom = crop.y + crop.height;
  const { movesLeft, movesRight, movesTop, movesBottom } = getMovedEdges(handle);
  // Each edge stays within the source image and at least 1 pixel from its opposite edge.
  if (movesLeft) left = clamp(pointerSourceX, 0, right - 1);
  if (movesRight) right = clamp(pointerSourceX, left + 1, startLayer.sourceWidth);
  if (movesTop) top = clamp(pointerSourceY, 0, bottom - 1);
  if (movesBottom) bottom = clamp(pointerSourceY, top + 1, startLayer.sourceHeight);

  const newCrop: Rect = { x: left, y: top, width: right - left, height: bottom - top };
  // Corners of the new crop, expressed in the start layer's unit square.
  const toUnit = (sourceX: number, sourceY: number): Point => ({
    x: (sourceX - crop.x) / crop.width,
    y: (sourceY - crop.y) / crop.height,
  });
  const unitCorners = [toUnit(left, top), toUnit(right, top), toUnit(right, bottom), toUnit(left, bottom)];
  const documentCorners = unitCorners.map((unitCorner) => applyMatrixToPoint(unitToDocument, unitCorner));
  if (documentCorners.some((corner) => corner === null)) {
    return null;
  }
  return { sourceCrop: newCrop, cornerQuad: documentCorners as unknown as Quad };
}

/**
 * Applies a layer crop result.
 * @param document - Source document.
 * @param layerId - Layer to crop.
 * @param cropResult - Output of cropLayerFromHandle.
 * @returns Updated document.
 */
export function applyLayerCrop(document: ImageDocument, layerId: LayerId, cropResult: LayerCropResult): ImageDocument {
  const layerIndex = document.layers.findIndex((layer) => layer.id === layerId);
  if (layerIndex < 0) {
    return document;
  }
  const updatedLayers = document.layers.slice();
  updatedLayers[layerIndex] = { ...document.layers[layerIndex]!, ...cropResult };
  return { ...document, layers: updatedLayers };
}

/**
 * Which sides of a rectangle a handle moves.
 * Corners: 0 top-left, 1 top-right, 2 bottom-right, 3 bottom-left.
 * Edges: 0 top, 1 right, 2 bottom, 3 left.
 */
function getMovedEdges(handle: TransformHandle): { movesLeft: boolean; movesRight: boolean; movesTop: boolean; movesBottom: boolean } {
  const isCorner = handle.kind === "corner";
  return {
    movesLeft: isCorner ? handle.index === 0 || handle.index === 3 : handle.index === 3,
    movesRight: isCorner ? handle.index === 1 || handle.index === 2 : handle.index === 1,
    movesTop: isCorner ? handle.index === 0 || handle.index === 1 : handle.index === 0,
    movesBottom: isCorner ? handle.index === 2 || handle.index === 3 : handle.index === 2,
  };
}

/** Limits a canvas edge to 1..MAX_CANVAS_EDGE_PX. */
function clampCanvasEdge(edgeLength: number): number {
  return clamp(edgeLength, 1, MAX_CANVAS_EDGE_PX);
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
