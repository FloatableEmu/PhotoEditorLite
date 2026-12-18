/**
 * Pure crop operations for the canvas and for individual layers.
 *
 * Both are non-destructive: no pixels are deleted.
 * - Canvas crop (Canvas Size dialog) changes the document bounds and shifts every layer, so pixels
 *   outside the new bounds still exist and reappear if the canvas grows again.
 * - Layer crop narrows the layer's `sourceCrop` (the part of the source image
 *   it shows) and moves its quad to match. Dragging back out restores pixels,
 *   up to the full source image.
 */
import { translateAndClipSelection } from "./selection-mask";
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  invertMatrix3,
  translateQuad,
  type Point,
  type Quad,
  type Rect,
} from "./geometry";
import { forEachLayerNode, type ImageDocument, type ImageLayer, type LayerId } from "./document-model";
import { computeLayerBounds, mapAllImageLayers, replaceImageLayer } from "./layer-operations";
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
  // Colour layers have no placement: they always follow the canvas size.
  const shifted = mapAllImageLayers(document, (layer) => ({
    ...layer,
    cornerQuad: translateQuad(layer.cornerQuad, -roundedRect.x, -roundedRect.y),
  }));
  // The selection stays over the same pixels: it moves with the origin and is cut at the new edges.
  const selection = translateAndClipSelection(document.selection, -roundedRect.x, -roundedRect.y, roundedRect.width, roundedRect.height);
  return { ...shifted, widthPx: roundedRect.width, heightPx: roundedRect.height, selection };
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

/** Where existing content stays when the canvas size changes (0 = left/top, 0.5 = centre, 1 = right/bottom). */
export interface CanvasAnchor {
  readonly horizontal: 0 | 0.5 | 1;
  readonly vertical: 0 | 0.5 | 1;
}

/**
 * Computes the crop rectangle that gives the canvas a new pixel size,
 * keeping content pinned to the anchor (like Photoshop's Canvas Size).
 * Shrinking crops; growing adds transparent space.
 * @param document - Current document.
 * @param newWidth - Target width in pixels.
 * @param newHeight - Target height in pixels.
 * @param anchor - Which part of the current canvas stays fixed.
 * @returns Rectangle in current document pixels, ready for cropCanvasToRect.
 */
export function computeCanvasRectForSize(document: ImageDocument, newWidth: number, newHeight: number, anchor: CanvasAnchor): Rect {
  const width = clampCanvasEdge(Math.round(newWidth));
  const height = clampCanvasEdge(Math.round(newHeight));
  return {
    x: Math.round((document.widthPx - width) * anchor.horizontal),
    y: Math.round((document.heightPx - height) * anchor.vertical),
    width,
    height,
  };
}

/**
 * Keeps the canvas aspect ratio when one dimension is edited with "linked" on.
 * @param editedValue - The value the user typed.
 * @param editedReference - The current canvas size along the edited axis.
 * @param otherReference - The current canvas size along the other axis.
 * @returns The other dimension, rounded, at least 1.
 */
export function computeLinkedDimension(editedValue: number, editedReference: number, otherReference: number): number {
  if (editedReference <= 0 || !Number.isFinite(editedValue)) {
    return otherReference;
  }
  return clampCanvasEdge(Math.round((editedValue * otherReference) / editedReference));
}

/**
 * The region that can contain visible pixels: the union of all visible
 * layers' outlines, rounded outward to whole pixels. Used to limit the
 * "crop to visible content" scan, which may reach beyond the canvas.
 * @param document - Document to inspect.
 * @returns Search region, or null when no layer is visible.
 */
export function computeVisibleLayersRegion(document: ImageDocument): Rect | null {
  // Leaves that can show anything: visible with opacity, and so is every group around them.
  const visibleBounds: Rect[] = [];
  forEachLayerNode(document.layers, (node, ancestors) => {
    const isShown = [...ancestors, node].every((member) => member.visible && member.opacity > 0);
    if (isShown && node.kind !== "group") {
      visibleBounds.push(computeLayerBounds(document, node)!);
    }
  });
  if (visibleBounds.length === 0) {
    return null;
  }
  const allCorners = visibleBounds.flatMap((bounds) => [
    { x: bounds.x, y: bounds.y },
    { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
  ]);
  const left = Math.floor(Math.min(...allCorners.map((corner) => corner.x)));
  const top = Math.floor(Math.min(...allCorners.map((corner) => corner.y)));
  const right = Math.ceil(Math.max(...allCorners.map((corner) => corner.x)));
  const bottom = Math.ceil(Math.max(...allCorners.map((corner) => corner.y)));
  return { x: left, y: top, width: clampCanvasEdge(right - left), height: clampCanvasEdge(bottom - top) };
}

/**
 * Where a layer's full, uncropped source image sits on the canvas. Used to
 * preview the cropped-away parts while cropping.
 * @param layer - Layer to inspect.
 * @returns Quad of the full source, or null if the layer quad is degenerate.
 */
export function computeFullSourceQuad(layer: ImageLayer): Quad | null {
  return mapSourceRectToQuad(layer, { x: 0, y: 0, width: layer.sourceWidth, height: layer.sourceHeight });
}

/**
 * Where a rectangle of a layer's source pixels sits on the canvas, through
 * the layer's crop and (possibly distorted) quad. Exact for perspective too,
 * because the corners go through the same homography the renderer uses.
 * @param layer - Layer whose placement to use.
 * @param sourceRect - Rectangle in the layer's source pixels.
 * @returns Its four corners on the canvas, or null if the layer quad is degenerate.
 */
export function mapSourceRectToQuad(layer: ImageLayer, sourceRect: Rect): Quad | null {
  const unitToDocument = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  if (!unitToDocument) {
    return null;
  }
  const crop = layer.sourceCrop;
  const toDocument = (sourceX: number, sourceY: number): Point | null =>
    applyMatrixToPoint(unitToDocument, { x: (sourceX - crop.x) / crop.width, y: (sourceY - crop.y) / crop.height });
  const left = sourceRect.x;
  const top = sourceRect.y;
  const right = sourceRect.x + sourceRect.width;
  const bottom = sourceRect.y + sourceRect.height;
  const corners = [toDocument(left, top), toDocument(right, top), toDocument(right, bottom), toDocument(left, bottom)];
  return corners.some((corner) => corner === null) ? null : (corners as unknown as Quad);
}

/**
 * Crops a layer to a rectangle of its source pixels (Crop Layer to
 * Selection). Non-destructive like every layer crop. The rectangle is
 * limited to the current crop, so this never uncovers hidden pixels.
 * @param layer - Layer to crop.
 * @param sourceRect - Rectangle in source pixels to keep.
 * @returns New crop and quad, or null when nothing of the layer would be left.
 */
export function cropLayerToSourceRect(layer: ImageLayer, sourceRect: Rect): LayerCropResult | null {
  const crop = layer.sourceCrop;
  const left = Math.max(crop.x, sourceRect.x);
  const top = Math.max(crop.y, sourceRect.y);
  const right = Math.min(crop.x + crop.width, sourceRect.x + sourceRect.width);
  const bottom = Math.min(crop.y + crop.height, sourceRect.y + sourceRect.height);
  if (right <= left || bottom <= top) {
    return null;
  }
  const newCrop = { x: left, y: top, width: right - left, height: bottom - top };
  const cornerQuad = mapSourceRectToQuad(layer, newCrop);
  return cornerQuad ? { sourceCrop: newCrop, cornerQuad } : null;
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
  const cornerQuad = mapSourceRectToQuad(startLayer, newCrop);
  return cornerQuad ? { sourceCrop: newCrop, cornerQuad } : null;
}

/**
 * Applies a layer crop result.
 * @param document - Source document.
 * @param layerId - Layer to crop.
 * @param cropResult - Output of cropLayerFromHandle.
 * @returns Updated document.
 */
export function applyLayerCrop(document: ImageDocument, layerId: LayerId, cropResult: LayerCropResult): ImageDocument {
  return replaceImageLayer(document, layerId, (layer) => ({ ...layer, ...cropResult }));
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
