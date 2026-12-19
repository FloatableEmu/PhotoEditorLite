/**
 * Pointer handling for Paint Brush (B), Draw (N) and Eraser (E).
 *
 * A stroke paints the active layer's own pixels. While the pointer moves,
 * each new piece of the stroke is composed on the CPU (document/brush-stroke.ts)
 * and written straight into the layer's texture, so the canvas shows it at
 * once. On release, only the rectangle the stroke changed is kept as an undo
 * patch (one undo step per stroke). Escape or a cancelled pointer puts the
 * original pixels back.
 *
 * - Shift+click draws a straight line from where the last stroke ended.
 * - [ and ] change the size.
 */
import { countLayersUsingPixelSource, findLayerById, type ImageLayer, type LayerId } from "../document/document-model";
import type { DocumentStore } from "../document/document-store";
import { parseHexColor, type RgbaImage } from "../document/flood-fill";
import type { Point, Rect } from "../document/geometry";
import { replaceLayerPixelSource } from "../document/layer-operations";
import { createPixelPatch, extractPixelRect, findChangedRect } from "../document/pixel-patch";
import { DabSpacer, LayerStroke, type StrokeKind, type StrokeSettings } from "../document/brush-stroke";
import type { WebGLRenderer } from "../render/webgl-renderer";
import { findEditableImageLayer } from "./editable-layer";
import { readWholeNumberInput, stepSizeInput } from "./form-inputs";
import { appendCircle, type CanvasToolInteraction } from "./selection-interaction";
import type { StatusMessageKind } from "./status-bar";
import type { ToolKind } from "./tool-state";

const MAX_PAINT_SIZE_PX = 500;
const DEFAULT_PAINT_SIZE_PX = 20;
const DEFAULT_PAINT_HARDNESS_PERCENT = 50;
const DEFAULT_SPACING_PERCENT = 15;
/** Draw places a dab at least every half pixel, so every pixel along the path is covered. */
const DRAW_SPACING_PX = 0.5;

/** Tool -> what its stroke does, and the verb used in messages. */
const STROKE_KIND_BY_TOOL: Partial<Record<ToolKind, { readonly kind: StrokeKind; readonly verb: string }>> = {
  "paint-brush": { kind: "paint", verb: "paint" },
  draw: { kind: "draw", verb: "draw" },
  eraser: { kind: "erase", verb: "erase" },
};

/** What the interaction needs from the app. */
export interface BrushInteractionHooks {
  /** Shows a message in the status bar. */
  showMessage(message: string, kind?: StatusMessageKind): void;
  /** @returns A new, unused pixel source id. */
  allocatePixelSourceId(): string;
  /** Asks whether to turn a text layer into pixels so it can be painted on. */
  offerTextConversion(layerId: LayerId, action: string): void;
}

/** A stroke in progress. */
interface ActiveStroke {
  readonly layerId: string;
  readonly pixelSourceId: string;
  readonly original: RgbaImage;
  readonly stroke: LayerStroke;
  readonly spacer: DabSpacer;
}

export class BrushInteraction implements CanvasToolInteraction {
  private activeStroke: ActiveStroke | null = null;
  private hoverPoint: Point | null = null;
  /** Where the last stroke ended, and on which layer, for Shift+click lines. */
  private lastStrokeEnd: { readonly point: Point; readonly layerId: string } | null = null;

  /**
   * @param store - Document store.
   * @param renderer - Reads and writes layer textures.
   * @param optionsBar - Holds the brush inputs and the shared colour swatch.
   * @param getTool - Returns the active tool.
   * @param hooks - App services.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly optionsBar: HTMLElement,
    private readonly getTool: () => ToolKind,
    private readonly hooks: BrushInteractionHooks,
  ) {}

  handlesTool(tool: ToolKind): boolean {
    return STROKE_KIND_BY_TOOL[tool] !== undefined;
  }

  pointerDown(documentPoint: Point, event: PointerEvent): boolean {
    const toolStroke = STROKE_KIND_BY_TOOL[this.getTool()];
    if (!toolStroke) {
      return false;
    }
    const document = this.store.getDocument();
    const found = findEditableImageLayer(document, "change", toolStroke.verb);
    if ("refusal" in found) {
      if (found.textLayerId) {
        this.hooks.offerTextConversion(found.textLayerId, toolStroke.verb);
      } else {
        this.hooks.showMessage(found.refusal, "warning");
      }
      return false;
    }
    try {
      const layer = this.ensureOwnPixels(found.layer);
      const original = this.renderer.readPixelSource(layer.pixelSourceId);
      if (!original) {
        return false;
      }
      const settings = this.readSettings(toolStroke.kind);
      const currentDocument = this.store.getDocument();
      this.activeStroke = {
        layerId: layer.id,
        pixelSourceId: layer.pixelSourceId,
        original,
        stroke: new LayerStroke(layer, original, settings, currentDocument.selection, currentDocument.widthPx, currentDocument.heightPx),
        spacer: new DabSpacer(settings.spacingPx),
      };
      const lastEnd = this.lastStrokeEnd;
      if (event.shiftKey && lastEnd && lastEnd.layerId === layer.id) {
        // Shift+click: a straight line from the end of the last stroke.
        this.addStrokePoint(lastEnd.point);
      }
      this.addStrokePoint(documentPoint);
      return true;
    } catch (error) {
      this.activeStroke = null;
      this.hooks.showMessage(`Could not ${toolStroke.verb}: ${error instanceof Error ? error.message : String(error)}`, "error");
      return false;
    }
  }

  pointerMove(documentPoint: Point): void {
    this.hoverPoint = documentPoint;
    if (this.activeStroke) {
      this.addStrokePoint(documentPoint);
    }
  }

  pointerUp(documentPoint: Point): void {
    const activeStroke = this.activeStroke;
    if (!activeStroke) {
      return;
    }
    this.addStrokePoint(documentPoint);
    this.activeStroke = null;
    this.lastStrokeEnd = { point: documentPoint, layerId: activeStroke.layerId };
    this.recordStroke(activeStroke);
  }

  keyDown(event: KeyboardEvent): boolean {
    if (event.key === "[" || event.key === "]") {
      stepSizeInput(this.optionsBar.querySelector<HTMLInputElement>("#paint-size"), 1, MAX_PAINT_SIZE_PX, DEFAULT_PAINT_SIZE_PX, event.key === "]" ? 1 : -1);
      return true;
    }
    if (event.key === "Escape" && this.activeStroke) {
      this.cancel();
      return true;
    }
    return false;
  }

  cancel(): void {
    const activeStroke = this.activeStroke;
    this.activeStroke = null;
    this.hoverPoint = null;
    const changedRect = activeStroke?.stroke.getChangedRect();
    if (activeStroke && changedRect) {
      // Put the original pixels back: nothing was recorded yet.
      this.renderer.writePixelRect(activeStroke.pixelSourceId, changedRect, extractPixelRect(activeStroke.original.pixels, activeStroke.original.width, changedRect));
    }
  }

  drawOverlay(overlay: SVGSVGElement, documentToScreen: (documentPoint: Point) => Point, zoom: number): void {
    if (this.hoverPoint) {
      appendCircle(overlay, documentToScreen(this.hoverPoint), Math.max(1, (this.readSize() / 2) * zoom), "brush-cursor");
    }
  }

  /** Adds a pointer position to the stroke and shows the new dabs at once. */
  private addStrokePoint(documentPoint: Point): void {
    const activeStroke = this.activeStroke;
    if (!activeStroke) {
      return;
    }
    const touchedRect = activeStroke.stroke.stampDabs(activeStroke.spacer.addPoint(documentPoint));
    if (touchedRect) {
      this.renderer.writePixelRect(activeStroke.pixelSourceId, touchedRect, activeStroke.stroke.composeRect(touchedRect));
    }
  }

  /**
   * Keeps the stroke as one undo step: only the pixels it really changed
   * (a stroke wholly outside the selection records nothing).
   */
  private recordStroke(activeStroke: ActiveStroke): void {
    const strokeRect = activeStroke.stroke.getChangedRect();
    if (!strokeRect) {
      return;
    }
    const { original } = activeStroke;
    const originalPixels = extractPixelRect(original.pixels, original.width, strokeRect);
    const changedInStroke = findChangedRect(originalPixels, activeStroke.stroke.composeRect(strokeRect), strokeRect.width, strokeRect.height);
    if (!changedInStroke) {
      return;
    }
    const changedRect: Rect = { ...changedInStroke, x: strokeRect.x + changedInStroke.x, y: strokeRect.y + changedInStroke.y };
    const patch = createPixelPatch(activeStroke.pixelSourceId, changedRect, extractPixelRect(original.pixels, original.width, changedRect));
    this.store.recordPixelEdit([patch]);
  }

  /**
   * Painting changes the texture in place, so a layer that shares its pixels
   * with another layer (a duplicate) first gets its own copy. Not an undo
   * step of its own: the copy holds the same pixels.
   * @returns The layer as it is now (with its own pixel source).
   */
  private ensureOwnPixels(layer: ImageLayer): ImageLayer {
    const document = this.store.getDocument();
    if (countLayersUsingPixelSource(document, layer.pixelSourceId) <= 1) {
      return layer;
    }
    const sharedPixels = this.renderer.readPixelSource(layer.pixelSourceId);
    if (!sharedPixels) {
      return layer;
    }
    const pixelSourceId = this.hooks.allocatePixelSourceId();
    this.renderer.uploadRgbaBytes(pixelSourceId, sharedPixels.width, sharedPixels.height, sharedPixels.pixels);
    this.store.applyChange((currentDocument) => replaceLayerPixelSource(currentDocument, layer.id, pixelSourceId), { recordHistory: false });
    const updatedLayer = findLayerById(this.store.getDocument(), layer.id);
    return updatedLayer?.kind === "image" ? updatedLayer : layer;
  }

  /**
   * Reads the options bar. Draw is always hard, full flow and dense; the
   * Eraser ignores the colour.
   * @param kind - What the stroke does.
   * @returns Settings for the whole stroke.
   */
  private readSettings(kind: StrokeKind): StrokeSettings {
    const diameterPx = this.readSize();
    const readPercent = (selector: string, minimum: number, fallback: number): number =>
      readWholeNumberInput(this.optionsBar.querySelector(selector), minimum, 100, fallback) / 100;
    const colorInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-color");
    const isDraw = kind === "draw";
    return {
      kind,
      diameterPx,
      hardness: isDraw ? 1 : readPercent("#paint-hardness", 0, DEFAULT_PAINT_HARDNESS_PERCENT),
      opacity: readPercent("#paint-opacity", 1, 100),
      flow: isDraw ? 1 : readPercent("#paint-flow", 1, 100),
      spacingPx: isDraw ? DRAW_SPACING_PX : diameterPx * readPercent("#paint-spacing", 1, DEFAULT_SPACING_PERCENT),
      color: parseHexColor(colorInput?.value ?? "#000000"),
    };
  }

  /** @returns Brush size in canvas pixels. */
  private readSize(): number {
    return readWholeNumberInput(this.optionsBar.querySelector("#paint-size"), 1, MAX_PAINT_SIZE_PX, DEFAULT_PAINT_SIZE_PX);
  }
}
