/**
 * Plain-data document model. It holds no pixels and no GPU handles, so a
 * document snapshot is a few hundred bytes. That keeps undo cheap: history
 * can store whole snapshots instead of pixel copies.
 *
 * Pixels live in the renderer's pixel store and are referenced by
 * `pixelSourceId`. Several layers (or several history snapshots) may refer to
 * the same source without duplicating memory.
 */
import { createQuadFromRect, type Quad, type Rect } from "./geometry";

export type LayerId = string;
export type PixelSourceId = string;

/** One image placed on the canvas. */
export interface ImageLayer {
  readonly id: LayerId;
  readonly name: string;
  readonly visible: boolean;
  /** 0 (invisible) .. 1 (fully opaque), multiplied with per-pixel alpha. */
  readonly opacity: number;
  /** Which decoded image this layer displays. */
  readonly pixelSourceId: PixelSourceId;
  /** Full size of the referenced source image, in source pixels. */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** Non-destructive crop into the source, in source pixels. Full image by default. */
  readonly sourceCrop: Rect;
  /** Where the cropped source's corners land on the canvas, in document pixels. */
  readonly cornerQuad: Quad;
}

/** The whole editable composition. */
export interface ImageDocument {
  readonly widthPx: number;
  readonly heightPx: number;
  /** Index 0 is the bottom of the stack; the last entry is drawn on top. */
  readonly layers: readonly ImageLayer[];
  readonly activeLayerId: LayerId | null;
}

/** Canvas size used until the first image defines it. */
export const DEFAULT_DOCUMENT_WIDTH = 1920;
export const DEFAULT_DOCUMENT_HEIGHT = 1080;

let nextLayerSequence = 1;

/**
 * Creates a unique layer id. Uniqueness only needs to hold within one app run.
 * @returns A new layer id.
 */
export function generateLayerId(): LayerId {
  const layerId = `layer-${nextLayerSequence}`;
  nextLayerSequence += 1;
  return layerId;
}

/**
 * Creates an empty document with a transparent background.
 * @param widthPx - Canvas width in pixels.
 * @param heightPx - Canvas height in pixels.
 * @returns The new document.
 */
export function createEmptyDocument(widthPx = DEFAULT_DOCUMENT_WIDTH, heightPx = DEFAULT_DOCUMENT_HEIGHT): ImageDocument {
  return { widthPx, heightPx, layers: [], activeLayerId: null };
}

/** Inputs needed to create an image layer. */
export interface ImageLayerInput {
  readonly name: string;
  readonly pixelSourceId: PixelSourceId;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** Top-left position on the canvas, in document pixels. */
  readonly positionX: number;
  readonly positionY: number;
}

/**
 * Creates a visible, fully opaque, untransformed image layer.
 * @param input - Source description and placement.
 * @returns The new layer.
 */
export function createImageLayer(input: ImageLayerInput): ImageLayer {
  return {
    id: generateLayerId(),
    name: input.name,
    visible: true,
    opacity: 1,
    pixelSourceId: input.pixelSourceId,
    sourceWidth: input.sourceWidth,
    sourceHeight: input.sourceHeight,
    sourceCrop: { x: 0, y: 0, width: input.sourceWidth, height: input.sourceHeight },
    cornerQuad: createQuadFromRect({
      x: input.positionX,
      y: input.positionY,
      width: input.sourceWidth,
      height: input.sourceHeight,
    }),
  };
}

/**
 * Looks up a layer by id.
 * @param document - Document to search.
 * @param layerId - Id to find.
 * @returns The layer, or undefined if absent.
 */
export function findLayerById(document: ImageDocument, layerId: LayerId | null): ImageLayer | undefined {
  return layerId === null ? undefined : document.layers.find((layer) => layer.id === layerId);
}

/**
 * Collects every pixel source the document still references.
 * @param document - Document to scan.
 * @returns Set of referenced pixel source ids.
 */
export function collectReferencedPixelSources(document: ImageDocument): Set<PixelSourceId> {
  return new Set(document.layers.map((layer) => layer.pixelSourceId));
}
