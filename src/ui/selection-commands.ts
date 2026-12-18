/**
 * Commands that make other tools respect the selection:
 * - Delete clears the selected pixels of the active layer.
 * - Layer via Copy (Ctrl+J) and Layer via Cut (Ctrl+Shift+J).
 * - Lift: Move and Transform with a selection cut it to its own layer first.
 * - Crop Canvas to Selection and Crop Layer to Selection.
 *
 * Every command is one undo step. The pixel work is in
 * document/selection-pixels.ts; this class finds the layer, explains why a
 * command cannot run, and commits the result.
 */
import type { DocumentStore } from "../document/document-store";
import { createImageLayer, findLayerById, type ImageDocument, type ImageLayer } from "../document/document-model";
import { computeFillRegion, type RgbaImage } from "../document/flood-fill";
import { insertLayerAbove, isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../document/layer-operations";
import { applyLayerCrop, cropCanvasToRect, cropLayerToSourceRect, mapSourceRectToQuad } from "../document/crop-operations";
import { mapSelectionToLayer } from "../document/selection-mask";
import { clearSelectedPixels, copySelectedPixels, findSelectedPixelsRect } from "../document/selection-pixels";
import type { WebGLRenderer } from "../render/webgl-renderer";
import type { StatusMessageKind } from "./status-bar";

/** What the commands need from the app. */
export interface SelectionCommandHooks {
  /** Shows a message in the status bar. */
  showMessage(message: string, kind?: StatusMessageKind): void;
  /** @returns A new, unused pixel source id. */
  allocatePixelSourceId(): string;
  /** Commits an in-place pixel edit (plus an optional document change) as one undo step. */
  commitLayerPixelEdit(
    layer: ImageLayer,
    originalImage: RgbaImage,
    editedPixels: Uint8Array,
    documentChange?: (document: ImageDocument) => ImageDocument,
  ): void;
}

/** Whether a command only reads the layer (copy) or changes it (clear, cut, crop). */
type LayerAccess = "read" | "change";

/** The active layer's pixels with the selection mapped onto them. */
interface SelectedLayerPixels {
  readonly layer: ImageLayer;
  readonly image: RgbaImage;
  /** Selection in the layer's own pixels, one byte per pixel. */
  readonly sourceMask: Uint8Array;
}

export class SelectionCommands {
  /**
   * @param store - Document store.
   * @param renderer - Reads and uploads layer pixels.
   * @param hooks - App services.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly hooks: SelectionCommandHooks,
  ) {}

  /** @returns True when something is selected. */
  hasSelection(): boolean {
    return this.store.getDocument().selection !== null;
  }

  /**
   * Delete with a selection: makes the selected pixels of the active layer
   * transparent (partly, for a soft selection). The selection stays.
   */
  clearSelectedPixels(): void {
    const selected = this.readSelectedLayerPixels("change", "clear");
    if (!selected) {
      return;
    }
    const clearedPixels = clearSelectedPixels(selected.image, selected.sourceMask);
    this.hooks.commitLayerPixelEdit(selected.layer, selected.image, clearedPixels);
  }

  /** Layer via Copy: the selected pixels become a new layer above; the original is unchanged. */
  copyToNewLayer(): void {
    this.liftToNewLayer("copy");
  }

  /** Layer via Cut: the selected pixels move to a new layer above. */
  cutToNewLayer(): void {
    this.liftToNewLayer("cut");
  }

  /**
   * Cuts the selection to its own layer so Move or Transform can act on it
   * (Andrew's decision 7). The new layer becomes active.
   * @returns The new layer, or null when nothing was lifted (the reason is shown).
   */
  liftSelectionForTransform(): ImageLayer | null {
    return this.liftToNewLayer("cut");
  }

  /**
   * Crops the canvas to the selection's bounding box. The selection stays over the same pixels.
   * @returns True when the canvas was cropped.
   */
  cropCanvasToSelection(): boolean {
    const selection = this.store.getDocument().selection;
    if (!selection) {
      this.hooks.showMessage("Select an area first, then crop to it.", "warning");
      return false;
    }
    this.store.applyChange((document) => cropCanvasToRect(document, selection.bounds));
    return true;
  }

  /**
   * Crops the active layer to the smallest box holding its selected,
   * non-transparent pixels (non-destructive, like dragging its crop handles).
   */
  cropLayerToSelection(): void {
    const selected = this.readSelectedLayerPixels("change", "crop");
    if (!selected) {
      return;
    }
    const selectedRect = findSelectedPixelsRect(selected.image, selected.sourceMask, computeFillRegion(selected.layer));
    const cropResult = selectedRect ? cropLayerToSourceRect(selected.layer, selectedRect) : null;
    if (!cropResult) {
      this.reportNothingSelectedOn(selected.layer);
      return;
    }
    this.store.applyChange((document) => applyLayerCrop(document, selected.layer.id, cropResult));
  }

  /**
   * Copies or cuts the selected pixels of the active layer to a new layer
   * just above it, as small as what it holds and placed exactly over the
   * original pixels (also on rotated or distorted layers). The selection is
   * dropped, like Photoshop, and the new layer becomes active.
   * @param mode - "copy" keeps the original; "cut" clears it.
   * @returns The new layer, or null when nothing happened.
   */
  private liftToNewLayer(mode: "copy" | "cut"): ImageLayer | null {
    const selected = this.readSelectedLayerPixels(mode === "copy" ? "read" : "change", mode);
    if (!selected) {
      return null;
    }
    const { layer, image, sourceMask } = selected;
    const copyRect = findSelectedPixelsRect(image, sourceMask, computeFillRegion(layer));
    const cornerQuad = copyRect ? mapSourceRectToQuad(layer, copyRect) : null;
    if (!copyRect || !cornerQuad) {
      this.reportNothingSelectedOn(layer);
      return null;
    }
    try {
      const pixelSourceId = this.hooks.allocatePixelSourceId();
      this.renderer.uploadRgbaBytes(pixelSourceId, copyRect.width, copyRect.height, copySelectedPixels(image, sourceMask, copyRect));
      const placedLayer = createImageLayer({
        name: `${layer.name} ${mode}`,
        pixelSourceId,
        sourceWidth: copyRect.width,
        sourceHeight: copyRect.height,
        positionX: 0,
        positionY: 0,
      });
      // Same opacity, so the picture looks unchanged after a cut.
      const newLayer: ImageLayer = { ...placedLayer, cornerQuad, opacity: layer.opacity };
      const addLayerAndDeselect = (document: ImageDocument): ImageDocument => ({
        ...insertLayerAbove(document, newLayer, layer.id),
        selection: null,
      });
      if (mode === "copy") {
        this.store.applyChange(addLayerAndDeselect);
      } else {
        this.hooks.commitLayerPixelEdit(layer, image, clearSelectedPixels(image, sourceMask), addLayerAndDeselect);
      }
      return newLayer;
    } catch (error) {
      this.hooks.showMessage(`Could not ${mode} the selection: ${error instanceof Error ? error.message : String(error)}`, "error");
      return null;
    }
  }

  /**
   * Checks that a selection exists and the active layer is one image layer
   * the command may use, then reads its pixels and maps the selection onto
   * them. Shows why when it cannot.
   * @param access - "change" also refuses locked layers.
   * @param commandName - Verb for messages ("clear", "copy", "cut", "crop").
   * @returns The layer, its pixels and the mapped selection, or null.
   */
  private readSelectedLayerPixels(access: LayerAccess, commandName: string): SelectedLayerPixels | null {
    const document = this.store.getDocument();
    const selection = document.selection;
    if (!selection) {
      this.hooks.showMessage(`Select an area first, then ${commandName} it.`, "warning");
      return null;
    }
    const layer = this.findUsableActiveLayer(document, access, commandName);
    const image = layer ? this.renderer.readPixelSource(layer.pixelSourceId) : null;
    if (!layer || !image) {
      return null;
    }
    return { layer, image, sourceMask: mapSelectionToLayer(layer, selection, document.widthPx, document.heightPx) };
  }

  /**
   * @param document - Current document.
   * @param access - "change" also refuses locked layers.
   * @param commandName - Verb for messages.
   * @returns The active layer when it is a visible image layer (and unlocked, for changes).
   */
  private findUsableActiveLayer(document: ImageDocument, access: LayerAccess, commandName: string): ImageLayer | undefined {
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (!activeLayer || !isLayerEffectivelyVisible(document, activeLayer.id)) {
      this.hooks.showMessage(`Select a visible layer to ${commandName} the selected area from.`, "warning");
      return undefined;
    }
    if (activeLayer.kind !== "image") {
      const kindName = activeLayer.kind === "group" ? "a group" : "a colour layer";
      this.hooks.showMessage(`The active layer is ${kindName}: select one image layer in the Layers panel to ${commandName} the selected area.`, "warning");
      return undefined;
    }
    if (access === "change" && isLayerEffectivelyLocked(document, activeLayer.id)) {
      this.hooks.showMessage(`"${activeLayer.name}" is locked.`, "warning");
      return undefined;
    }
    return activeLayer;
  }

  /** Explains that the selection covers no pixels of the layer. */
  private reportNothingSelectedOn(layer: ImageLayer): void {
    this.hooks.showMessage(`The selected area has no pixels on "${layer.name}".`, "warning");
  }
}

