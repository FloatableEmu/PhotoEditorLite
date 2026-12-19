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
import type { SelectionMask } from "./selection-mask";

export type LayerId = string;
export type PixelSourceId = string;

/** Straight (non-premultiplied) colour, each channel 0..255. */
export interface RgbaColor {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
  readonly alpha: number;
}

/** What every kind of layer has. */
interface LayerBase {
  readonly id: LayerId;
  readonly name: string;
  readonly visible: boolean;
  /** 0 (invisible) .. 1 (fully opaque), multiplied with per-pixel alpha. */
  readonly opacity: number;
  /** Locked layers (or layers inside a locked group) cannot be moved, transformed, cropped, filled or deleted. */
  readonly locked: boolean;
}

/** One image placed on the canvas. */
export interface ImageLayer extends LayerBase {
  readonly kind: "image";
  /** Which decoded image this layer displays. */
  readonly pixelSourceId: PixelSourceId;
  /** Full size of the referenced source image, in source pixels. */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** Non-destructive crop into the source, in source pixels. Full image by default. */
  readonly sourceCrop: Rect;
  /** Where the cropped source's corners land on the canvas, in document pixels. */
  readonly cornerQuad: Quad;
  /**
   * Present on text layers only. The layer's pixels are always drawn from
   * this text, so editing the text redraws them. Any pixel edit (brush,
   * fill, eraser, clearing) removes it, which turns the layer into plain pixels.
   */
  readonly text?: TextLayerContent;
}

/** How a text layer lines up its lines. */
export type TextAlignment = "left" | "center" | "right";

/** Font and colour of a text layer (one style for the whole layer). */
export interface TextStyle {
  /** CSS font family name, e.g. "Segoe UI". */
  readonly fontFamily: string;
  /** Font size in text-space pixels (canvas pixels before any transform). */
  readonly fontSizePx: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly alignment: TextAlignment;
  readonly color: RgbaColor;
}

/**
 * The editable content of a text layer.
 *
 * "Text space" is the layer's own unrotated coordinate system: one unit is
 * one canvas pixel before any transform, and (0, 0) is the anchor, which is
 * the clicked point for point text or the top-left corner for a text box.
 */
export interface TextLayerContent {
  /** The text; "\n" starts a new line. */
  readonly text: string;
  readonly style: TextStyle;
  /** Null for point text (lines only break at "\n"); otherwise the box width in text space, and lines wrap to it. */
  readonly boxWidth: number | null;
  /**
   * Where the layer's pixels sit in text space (the layout plus a small
   * margin for glyphs that reach past it). Kept so a redraw of a different
   * size can be placed exactly where the old one was, transform included.
   */
  readonly rasterRect: Rect;
}

/** A live solid colour that always covers the whole canvas, whatever its size. */
export interface ColorLayer extends LayerBase {
  readonly kind: "color";
  readonly color: RgbaColor;
}

/**
 * A group of layers that acts as one: moved and transformed together, shown
 * and hidden together, and drawn as one image when its opacity is below 1.
 */
export interface GroupLayer extends LayerBase {
  readonly kind: "group";
  /** Index 0 is the bottom of the group; groups may contain groups. */
  readonly children: readonly LayerNode[];
}

/** Any entry in the layer stack. */
export type LayerNode = ImageLayer | ColorLayer | GroupLayer;

/** The whole editable composition. */
export interface ImageDocument {
  readonly widthPx: number;
  readonly heightPx: number;
  /** Top level of the layer tree. Index 0 is the bottom of the stack; the last entry is drawn on top. */
  readonly layers: readonly LayerNode[];
  readonly activeLayerId: LayerId | null;
  /** The selected area of the canvas, or null when nothing is selected (tools then act on everything). */
  readonly selection: SelectionMask | null;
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
  return { widthPx, heightPx, layers: [], activeLayerId: null, selection: null };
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
    kind: "image",
    id: generateLayerId(),
    name: input.name,
    visible: true,
    opacity: 1,
    locked: false,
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
 * Creates a visible colour layer.
 * @param name - Layer name.
 * @param color - Fill colour.
 * @returns The new layer.
 */
export function createColorLayer(name: string, color: RgbaColor): ColorLayer {
  return { kind: "color", id: generateLayerId(), name, visible: true, opacity: 1, locked: false, color };
}

/**
 * Creates a visible group.
 * @param name - Group name.
 * @param children - Members, bottom to top.
 * @returns The new group.
 */
export function createGroupLayer(name: string, children: readonly LayerNode[]): GroupLayer {
  return { kind: "group", id: generateLayerId(), name, visible: true, opacity: 1, locked: false, children };
}

/**
 * Calls back for every node in the tree, depth first, bottom to top within
 * each level, parents before their children.
 * @param nodes - Nodes to walk (e.g. document.layers).
 * @param visit - Receives each node and its chain of ancestors (outermost first).
 */
export function forEachLayerNode(
  nodes: readonly LayerNode[],
  visit: (node: LayerNode, ancestors: readonly GroupLayer[]) => void,
  ancestors: readonly GroupLayer[] = [],
): void {
  for (const node of nodes) {
    visit(node, ancestors);
    if (node.kind === "group") {
      forEachLayerNode(node.children, visit, [...ancestors, node]);
    }
  }
}

/**
 * Looks up a layer (of any kind) anywhere in the tree.
 * @param document - Document to search.
 * @param layerId - Id to find.
 * @returns The layer, or undefined if absent.
 */
export function findLayerById(document: ImageDocument, layerId: LayerId | null): LayerNode | undefined {
  return layerId === null ? undefined : findLayerWithAncestors(document, layerId)?.node;
}

/**
 * Looks up a layer and the groups it sits in.
 * @param document - Document to search.
 * @param layerId - Id to find.
 * @returns The layer and its ancestors (outermost first), or undefined if absent.
 */
export function findLayerWithAncestors(
  document: ImageDocument,
  layerId: LayerId,
): { node: LayerNode; ancestors: readonly GroupLayer[] } | undefined {
  let found: { node: LayerNode; ancestors: readonly GroupLayer[] } | undefined;
  forEachLayerNode(document.layers, (node, ancestors) => {
    if (!found && node.id === layerId) {
      found = { node, ancestors };
    }
  });
  return found;
}

/**
 * Collects every pixel source the document still references.
 * @param document - Document to scan.
 * @returns Set of referenced pixel source ids.
 */
export function collectReferencedPixelSources(document: ImageDocument): Set<PixelSourceId> {
  const referencedSources = new Set<PixelSourceId>();
  forEachLayerNode(document.layers, (node) => {
    if (node.kind === "image") {
      referencedSources.add(node.pixelSourceId);
    }
  });
  return referencedSources;
}

/**
 * Counts the image layers in the document that display a pixel source.
 * An in-place pixel edit is only safe when exactly one layer uses the source.
 * @param document - Document to scan.
 * @param pixelSourceId - Source to look for.
 * @returns Number of image layers using it.
 */
export function countLayersUsingPixelSource(document: ImageDocument, pixelSourceId: PixelSourceId): number {
  let layerCount = 0;
  forEachLayerNode(document.layers, (node) => {
    if (node.kind === "image" && node.pixelSourceId === pixelSourceId) {
      layerCount += 1;
    }
  });
  return layerCount;
}
