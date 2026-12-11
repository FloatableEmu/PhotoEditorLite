/**
 * Pure document operations. Each takes a document and returns a new one
 * without mutating the input, so the store (and later the undo history) can
 * keep old snapshots safely. Operations on an unknown layer id return the
 * input unchanged rather than throwing.
 */
import { createQuadFromRect, isPointInsideQuad, translateQuad, type Point, type Quad } from "./geometry";
import { computeQuadCentroid } from "./transform-math";
import type { ImageDocument, ImageLayer, LayerId, PixelSourceId } from "./document-model";

/**
 * Replaces one layer by applying an updater to it.
 * @param document - Source document.
 * @param layerId - Layer to update.
 * @param updateLayerFn - Returns the replacement layer.
 * @returns Updated document, or the same document if the layer does not exist.
 */
function updateLayer(
  document: ImageDocument,
  layerId: LayerId,
  updateLayerFn: (layer: ImageLayer) => ImageLayer,
): ImageDocument {
  const layerIndex = document.layers.findIndex((layer) => layer.id === layerId);
  if (layerIndex < 0) {
    return document;
  }
  const updatedLayers = document.layers.slice();
  updatedLayers[layerIndex] = updateLayerFn(document.layers[layerIndex]!);
  return { ...document, layers: updatedLayers };
}

/**
 * Adds a layer at the top of the stack and makes it active.
 * @param document - Source document.
 * @param layer - Layer to add.
 * @returns Updated document.
 */
export function addLayerOnTop(document: ImageDocument, layer: ImageLayer): ImageDocument {
  return { ...document, layers: [...document.layers, layer], activeLayerId: layer.id };
}

/**
 * Inserts a layer directly above another one and makes it active. If the
 * reference layer is missing, the new layer goes on top.
 * @param document - Source document.
 * @param layer - Layer to insert.
 * @param referenceLayerId - Layer the new one should sit above.
 * @returns Updated document.
 */
export function insertLayerAbove(document: ImageDocument, layer: ImageLayer, referenceLayerId: LayerId): ImageDocument {
  const referenceIndex = document.layers.findIndex((existingLayer) => existingLayer.id === referenceLayerId);
  if (referenceIndex < 0) {
    return addLayerOnTop(document, layer);
  }
  const updatedLayers = document.layers.slice();
  // Layers are stored bottom to top, so "above" is the next index.
  updatedLayers.splice(referenceIndex + 1, 0, layer);
  return { ...document, layers: updatedLayers, activeLayerId: layer.id };
}

/**
 * Points a layer at different pixels of the same size (a destructive edit
 * such as a fill). The old pixel source stays alive while undo history
 * still references it.
 * @param document - Source document.
 * @param layerId - Layer to update.
 * @param pixelSourceId - Replacement pixels; must match the layer's source size.
 * @returns Updated document.
 */
export function replaceLayerPixelSource(document: ImageDocument, layerId: LayerId, pixelSourceId: PixelSourceId): ImageDocument {
  return updateLayer(document, layerId, (layer) => ({ ...layer, pixelSourceId }));
}

/**
 * Removes a layer. If it was active, the layer below it (or the new bottom
 * layer) becomes active.
 * @param document - Source document.
 * @param layerId - Layer to remove.
 * @returns Updated document.
 */
export function removeLayer(document: ImageDocument, layerId: LayerId): ImageDocument {
  const layerIndex = document.layers.findIndex((layer) => layer.id === layerId);
  if (layerIndex < 0) {
    return document;
  }
  const remainingLayers = document.layers.filter((layer) => layer.id !== layerId);
  let activeLayerId = document.activeLayerId;
  if (activeLayerId === layerId) {
    const fallbackLayer = remainingLayers[Math.max(0, layerIndex - 1)];
    activeLayerId = fallbackLayer ? fallbackLayer.id : null;
  }
  return { ...document, layers: remainingLayers, activeLayerId };
}

/**
 * Moves a layer up (positive steps) or down (negative steps) in the stack.
 * The result is clamped to the stack bounds.
 * @param document - Source document.
 * @param layerId - Layer to move.
 * @param steps - Number of positions; positive is toward the top.
 * @returns Updated document.
 */
export function moveLayerInStack(document: ImageDocument, layerId: LayerId, steps: number): ImageDocument {
  const currentIndex = document.layers.findIndex((layer) => layer.id === layerId);
  if (currentIndex < 0) {
    return document;
  }
  const targetIndex = Math.min(document.layers.length - 1, Math.max(0, currentIndex + steps));
  if (targetIndex === currentIndex) {
    return document;
  }
  const reorderedLayers = document.layers.slice();
  const [movedLayer] = reorderedLayers.splice(currentIndex, 1);
  reorderedLayers.splice(targetIndex, 0, movedLayer!);
  return { ...document, layers: reorderedLayers };
}

/**
 * Shows or hides a layer.
 * @param document - Source document.
 * @param layerId - Layer to change.
 * @param visible - New visibility.
 * @returns Updated document.
 */
export function setLayerVisibility(document: ImageDocument, layerId: LayerId, visible: boolean): ImageDocument {
  return updateLayer(document, layerId, (layer) => ({ ...layer, visible }));
}

/**
 * Sets layer opacity, clamped to 0..1.
 * @param document - Source document.
 * @param layerId - Layer to change.
 * @param opacity - New opacity.
 * @returns Updated document.
 */
export function setLayerOpacity(document: ImageDocument, layerId: LayerId, opacity: number): ImageDocument {
  const clampedOpacity = Math.min(1, Math.max(0, opacity));
  return updateLayer(document, layerId, (layer) => ({ ...layer, opacity: clampedOpacity }));
}

/**
 * Selects the active layer. Unknown ids clear the selection.
 * @param document - Source document.
 * @param layerId - Layer to activate, or null for none.
 * @returns Updated document.
 */
export function setActiveLayer(document: ImageDocument, layerId: LayerId | null): ImageDocument {
  const exists = layerId !== null && document.layers.some((layer) => layer.id === layerId);
  const activeLayerId = exists ? layerId : null;
  return activeLayerId === document.activeLayerId ? document : { ...document, activeLayerId };
}

/**
 * Moves a layer on the canvas.
 * @param document - Source document.
 * @param layerId - Layer to move.
 * @param deltaX - Horizontal offset in document pixels.
 * @param deltaY - Vertical offset in document pixels.
 * @returns Updated document.
 */
export function translateLayer(document: ImageDocument, layerId: LayerId, deltaX: number, deltaY: number): ImageDocument {
  return updateLayer(document, layerId, (layer) => ({
    ...layer,
    cornerQuad: translateQuad(layer.cornerQuad, deltaX, deltaY),
  }));
}

/**
 * Finds the topmost visible layer whose placement contains a point.
 * Hit testing uses the layer outline, not per-pixel alpha.
 * @param document - Document to search.
 * @param documentPoint - Point in document pixels.
 * @returns The layer, or undefined when nothing is under the point.
 */
export function findTopmostLayerAtPoint(document: ImageDocument, documentPoint: Point): ImageLayer | undefined {
  for (let index = document.layers.length - 1; index >= 0; index -= 1) {
    const layer = document.layers[index]!;
    if (layer.visible && isPointInsideQuad(layer.cornerQuad, documentPoint)) {
      return layer;
    }
  }
  return undefined;
}

/**
 * Replaces a layer's placement quad (used by every Transform tool mode).
 * @param document - Source document.
 * @param layerId - Layer to place.
 * @param cornerQuad - New quad in document pixels.
 * @returns Updated document.
 */
export function setLayerQuad(document: ImageDocument, layerId: LayerId, cornerQuad: Quad): ImageDocument {
  return updateLayer(document, layerId, (layer) => ({ ...layer, cornerQuad }));
}

/**
 * Removes all scaling, rotation, skew and distortion from a layer. It becomes
 * an upright rectangle at its native pixel size, centred where it was and
 * snapped to whole pixels.
 * @param document - Source document.
 * @param layerId - Layer to reset.
 * @returns Updated document.
 */
export function resetLayerTransform(document: ImageDocument, layerId: LayerId): ImageDocument {
  return updateLayer(document, layerId, (layer) => {
    const centre = computeQuadCentroid(layer.cornerQuad);
    const { width, height } = layer.sourceCrop;
    return {
      ...layer,
      cornerQuad: createQuadFromRect({
        x: Math.round(centre.x - width / 2),
        y: Math.round(centre.y - height / 2),
        width,
        height,
      }),
    };
  });
}
