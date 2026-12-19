/**
 * Pure document operations for text layers: creating one, redrawing one in
 * place (keeping its move/rotate/skew/distort), mapping points between text
 * space and the canvas, and turning a text layer into plain pixels.
 *
 * A text layer is an ImageLayer with a `text` field, so every other tool,
 * the renderer and all exports treat it as an ordinary image.
 */
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  createQuadFromRect,
  invertMatrix3,
  type Matrix3,
  type Point,
  type Quad,
  type Rect,
} from "./geometry";
import {
  createImageLayer,
  forEachLayerNode,
  type ImageDocument,
  type ImageLayer,
  type LayerId,
  type PixelSourceId,
  type TextLayerContent,
} from "./document-model";
import { isLayerEffectivelyVisible, mapAllImageLayers, replaceImageLayer } from "./layer-operations";
import { computeTextRasterMargin } from "./text-layout";

/** An image layer that holds editable text. */
export type TextLayer = ImageLayer & { readonly text: TextLayerContent };

/**
 * @param layer - Any image layer.
 * @returns True for a text layer.
 */
export function isTextLayer(layer: ImageLayer): layer is TextLayer {
  return layer.text !== undefined;
}

/**
 * Creates a new, untransformed text layer whose anchor sits at a canvas point.
 * @param name - Layer name.
 * @param anchor - Where text space (0, 0) lands on the canvas.
 * @param content - Text, style and raster rectangle.
 * @param pixelSourceId - The drawn text.
 * @returns The new layer.
 */
export function createTextLayer(name: string, anchor: Point, content: TextLayerContent, pixelSourceId: PixelSourceId): TextLayer {
  const { rasterRect } = content;
  const layer = createImageLayer({
    name,
    pixelSourceId,
    sourceWidth: rasterRect.width,
    sourceHeight: rasterRect.height,
    positionX: anchor.x + rasterRect.x,
    positionY: anchor.y + rasterRect.y,
  });
  return { ...layer, text: content };
}

/**
 * The matrix taking text-space points to the canvas, through the layer's
 * crop and corner quad (so rotation, skew and perspective all apply).
 * @param layer - Text layer.
 * @returns Row-major homography, or null for a degenerate placement.
 */
export function computeTextToDocumentMatrix(layer: TextLayer): Matrix3 | null {
  const unitSquareToDocument = computeUnitSquareToQuadMatrix(layer.cornerQuad);
  if (!unitSquareToDocument) {
    return null;
  }
  const { sourceCrop } = layer;
  const { rasterRect } = layer.text;
  // Text space -> source pixel -> unit square of the cropped source.
  const textToUnitSquare: Matrix3 = [
    1 / sourceCrop.width,
    0,
    (-rasterRect.x - sourceCrop.x) / sourceCrop.width,
    0,
    1 / sourceCrop.height,
    (-rasterRect.y - sourceCrop.y) / sourceCrop.height,
    0,
    0,
    1,
  ];
  return multiplyMatrix3(unitSquareToDocument, textToUnitSquare);
}

/**
 * @param layer - Text layer.
 * @param textPoint - Point in text space.
 * @returns The point on the canvas, or null for a degenerate placement.
 */
export function mapTextPointToDocument(layer: TextLayer, textPoint: Point): Point | null {
  const matrix = computeTextToDocumentMatrix(layer);
  return matrix ? applyMatrixToPoint(matrix, textPoint) : null;
}

/**
 * @param layer - Text layer.
 * @param documentPoint - Point on the canvas.
 * @returns The point in text space, or null for a degenerate placement.
 */
export function mapDocumentPointToText(layer: TextLayer, documentPoint: Point): Point | null {
  const matrix = computeTextToDocumentMatrix(layer);
  const inverse = matrix ? invertMatrix3(matrix) : null;
  return inverse ? applyMatrixToPoint(inverse, documentPoint) : null;
}

/**
 * @param layer - Text layer.
 * @param textRect - Rectangle in text space.
 * @returns Its four corners on the canvas (clockwise from top-left), or null.
 */
export function mapTextRectToDocument(layer: TextLayer, textRect: Rect): Quad | null {
  const matrix = computeTextToDocumentMatrix(layer);
  if (!matrix) {
    return null;
  }
  const corners = createQuadFromRect(textRect).map((corner) => applyMatrixToPoint(matrix, corner));
  return corners.every((corner): corner is Point => corner !== null) ? (corners as unknown as Quad) : null;
}

/**
 * Points a text layer at newly drawn pixels for new content. The new pixels
 * may be a different size; they are placed with the layer's current
 * transform so the anchor stays put and any rotation or distortion is kept.
 * A layer crop is dropped, because it described the old pixels.
 * @param document - Source document.
 * @param layerId - Text layer to update.
 * @param content - New text, style and raster rectangle.
 * @param pixelSourceId - The newly drawn text.
 * @returns Updated document (unchanged if the layer is not a text layer).
 */
export function redrawTextLayer(document: ImageDocument, layerId: LayerId, content: TextLayerContent, pixelSourceId: PixelSourceId): ImageDocument {
  return replaceImageLayer(document, layerId, (layer) => {
    if (!isTextLayer(layer)) {
      return layer;
    }
    const newQuad = mapTextRectToDocument(layer, content.rasterRect);
    if (!newQuad) {
      return layer;
    }
    const { width, height } = content.rasterRect;
    return {
      ...layer,
      pixelSourceId,
      sourceWidth: width,
      sourceHeight: height,
      sourceCrop: { x: 0, y: 0, width, height },
      cornerQuad: newQuad,
      text: content,
    };
  });
}

/**
 * Turns a text layer into a plain image layer (Photoshop's "Rasterize").
 * The pixels stay as they are; the text can no longer be edited.
 * @param document - Source document.
 * @param layerId - Layer to convert.
 * @returns Updated document (unchanged if the layer holds no text).
 */
export function convertTextLayerToPixels(document: ImageDocument, layerId: LayerId): ImageDocument {
  return replaceImageLayer(document, layerId, (layer) => (isTextLayer(layer) ? withoutText(layer) : layer));
}

/**
 * Safety net for in-place pixel edits: any text layer whose pixels were
 * written to no longer matches its text, so it becomes a plain image layer.
 * @param document - Source document.
 * @param editedSourceIds - Pixel sources that were changed.
 * @returns Updated document, or the same object when no text layer was affected.
 */
export function convertTextLayersUsingSources(document: ImageDocument, editedSourceIds: ReadonlySet<PixelSourceId>): ImageDocument {
  let anyConverted = false;
  forEachLayerNode(document.layers, (node) => {
    anyConverted ||= node.kind === "image" && isTextLayer(node) && editedSourceIds.has(node.pixelSourceId);
  });
  if (!anyConverted) {
    return document;
  }
  return mapAllImageLayers(document, (layer) => (isTextLayer(layer) && editedSourceIds.has(layer.pixelSourceId) ? withoutText(layer) : layer));
}

/**
 * Finds the topmost visible text layer whose lines contain a canvas point.
 * @param document - Document to search.
 * @param documentPoint - Point on the canvas.
 * @returns The text layer, or undefined.
 */
export function findTextLayerAtPoint(document: ImageDocument, documentPoint: Point): TextLayer | undefined {
  let topmostHit: TextLayer | undefined;
  // forEachLayerNode walks bottom to top, so the last hit is the topmost.
  forEachLayerNode(document.layers, (node) => {
    if (node.kind !== "image" || !isTextLayer(node) || !isLayerEffectivelyVisible(document, node.id)) {
      return;
    }
    const textPoint = mapDocumentPointToText(node, documentPoint);
    // Hit the lines themselves, not the empty margin drawn around them.
    const { rasterRect, style } = node.text;
    const margin = computeTextRasterMargin(style.fontSizePx);
    if (
      textPoint &&
      textPoint.x >= rasterRect.x + margin &&
      textPoint.x <= rasterRect.x + rasterRect.width - margin &&
      textPoint.y >= rasterRect.y + margin &&
      textPoint.y <= rasterRect.y + rasterRect.height - margin
    ) {
      topmostHit = node;
    }
  });
  return topmostHit;
}

/** @returns The layer without its text field. */
function withoutText(layer: ImageLayer): ImageLayer {
  const { text: _droppedText, ...plainLayer } = layer;
  return plainLayer;
}

/** @returns first × second for row-major 3×3 matrices. */
function multiplyMatrix3(first: Matrix3, second: Matrix3): Matrix3 {
  const product: number[] = [];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let sum = 0;
      for (let inner = 0; inner < 3; inner += 1) {
        sum += first[row * 3 + inner]! * second[inner * 3 + column]!;
      }
      product.push(sum);
    }
  }
  return product as unknown as Matrix3;
}
