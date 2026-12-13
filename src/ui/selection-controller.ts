/**
 * Selection commands: Matching Colour Selection clicks, Select All,
 * Deselect and Invert Selection. Reads the selection options from the
 * options bar and applies every change to the document as one undo step.
 *
 * Kept out of app.ts so the selection tools grow in one place. Pixel maths
 * lives in document/selection-mask.ts and document/flood-fill.ts.
 */
import type { DocumentStore } from "../document/document-store";
import { findLayerById, type ImageDocument, type ImageLayer } from "../document/document-model";
import type { Point } from "../document/geometry";
import {
  computeFillCoverage,
  computeFillMask,
  computeFillRegion,
  mapDocumentPointToSourcePixel,
  MAX_EDGE_BLEND,
  MAX_FEATHER_RADIUS_PX,
  MAX_FILL_TOLERANCE,
  type FillOptions,
} from "../document/flood-fill";
import { isLayerEffectivelyVisible } from "../document/layer-operations";
import {
  combineSelections,
  createFullCanvasSelection,
  createSelectionFromCoverage,
  invertSelection,
  limitMaskByAlpha,
  mapLayerMaskToCanvas,
  resolveCombineMode,
  type SelectionCombineMode,
  type SelectionMask,
} from "../document/selection-mask";
import type { WebGLRenderer } from "../render/webgl-renderer";
import { readWholeNumberInput } from "./form-inputs";
import type { StatusMessageKind } from "./status-bar";

/** Tolerance used when the input holds no usable number. */
const DEFAULT_SELECT_TOLERANCE = 32;

/** Settings shared by the colour-based selection tools. */
export interface SelectionOptions {
  readonly fillOptions: FillOptions;
  readonly featherRadius: number;
  readonly includeTransparentPixels: boolean;
  readonly combineMode: SelectionCombineMode;
}

/** Modifier keys held during a selection gesture. */
export interface SelectionModifiers {
  readonly isShiftHeld: boolean;
  readonly isAltHeld: boolean;
}

export type StatusReporter = (message: string, kind?: StatusMessageKind) => void;

export class SelectionController {
  /**
   * @param store - Document store; every selection change goes through it.
   * @param renderer - Source of layer pixels.
   * @param optionsBar - Holds the #select-* option inputs and combine-mode buttons.
   * @param reportStatus - Shows a message in the status bar.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly optionsBar: HTMLElement,
    private readonly reportStatus: StatusReporter,
  ) {
    this.bindCombineModeButtons();
  }

  /**
   * Matching Colour Selection click: selects the pixels of the active layer
   * that match the clicked colour (connected to it when Contiguous is on),
   * then merges them with the current selection.
   * @param documentPoint - Click position in document pixels.
   * @param modifiers - Shift adds, Alt subtracts, both intersect.
   */
  selectMatchingColourAt(documentPoint: Point, modifiers: SelectionModifiers): void {
    const document = this.store.getDocument();
    const layer = this.findSampleLayer(document);
    if (!layer) {
      return;
    }
    const seedPixel = mapDocumentPointToSourcePixel(layer, documentPoint);
    if (!seedPixel) {
      this.reportStatus("Click inside the selected layer to pick its colour.", "warning");
      return;
    }
    try {
      const layerImage = this.renderer.readPixelSource(layer.pixelSourceId);
      if (!layerImage) {
        return;
      }
      const options = this.readOptions();
      const sourceMask = computeFillMask(layerImage, computeFillRegion(layer), seedPixel, options.fillOptions);
      if (!options.includeTransparentPixels) {
        limitMaskByAlpha(sourceMask, layerImage.pixels);
      }
      const piece = this.projectToCanvasSelection(layer, sourceMask, document, options.featherRadius);
      const combineMode = resolveCombineMode(options.combineMode, modifiers.isShiftHeld, modifiers.isAltHeld);
      this.applySelection(combineSelections(document.selection, piece, combineMode));
    } catch (error) {
      this.reportStatus(`Selection failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  /** Selects the whole canvas (Ctrl+A). */
  selectAll(): void {
    const document = this.store.getDocument();
    this.applySelection(createFullCanvasSelection(document.widthPx, document.heightPx));
  }

  /** Removes the selection (Ctrl+D). */
  deselect(): void {
    this.applySelection(null);
  }

  /**
   * Inverts the selection (Ctrl+Shift+I). With "Include transparent pixels"
   * off, pixels are capped by the active layer's alpha, so transparent
   * pixels stay unselected and half-transparent ones are half selected.
   */
  invert(): void {
    const document = this.store.getDocument();
    try {
      const alphaLimit = this.readOptions().includeTransparentPixels ? null : this.buildActiveLayerAlphaLimit(document);
      this.applySelection(invertSelection(document.selection, document.widthPx, document.heightPx, alphaLimit));
    } catch (error) {
      this.reportStatus(`Invert failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  /** Stores the new selection as one undo step (no step when nothing changes). */
  private applySelection(selection: SelectionMask | null): void {
    this.store.applyChange((document) => (document.selection === selection ? document : { ...document, selection }));
  }

  /**
   * Maps a mask in the layer's pixels onto the canvas and feathers it there,
   * so the feather radius is in canvas pixels whatever the layer's scale.
   */
  private projectToCanvasSelection(layer: ImageLayer, sourceMask: Uint8Array, document: ImageDocument, featherRadius: number): SelectionMask | null {
    const canvasMask = mapLayerMaskToCanvas(layer, sourceMask, document.widthPx, document.heightPx);
    const canvasRect = { x: 0, y: 0, width: document.widthPx, height: document.heightPx };
    const coverage = computeFillCoverage(canvasMask, document.widthPx, canvasRect, featherRadius);
    return coverage ? createSelectionFromCoverage(coverage) : null;
  }

  /**
   * The active layer's alpha on the canvas, used as a cap when inverting.
   * @returns Canvas-sized alpha, or null when there is no visible image layer to take it from.
   */
  private buildActiveLayerAlphaLimit(document: ImageDocument): Uint8Array | null {
    const activeNode = findLayerById(document, document.activeLayerId);
    if (activeNode?.kind !== "image") {
      return null;
    }
    const layerImage = this.renderer.readPixelSource(activeNode.pixelSourceId);
    if (!layerImage) {
      return null;
    }
    const alphaMask = new Uint8Array(layerImage.width * layerImage.height).fill(255);
    limitMaskByAlpha(alphaMask, layerImage.pixels);
    return mapLayerMaskToCanvas(activeNode, alphaMask, document.widthPx, document.heightPx);
  }

  /**
   * Colour selection samples the active layer only. Shows why when the
   * active layer is not a visible image layer. Locked layers are fine: they
   * are only read.
   * @returns The layer to sample, or undefined.
   */
  private findSampleLayer(document: ImageDocument): ImageLayer | undefined {
    const activeNode = findLayerById(document, document.activeLayerId);
    if (!activeNode || !isLayerEffectivelyVisible(document, activeNode.id)) {
      this.reportStatus("Select a visible layer to pick colours from.", "warning");
      return undefined;
    }
    if (activeNode.kind !== "image") {
      this.reportStatus("Matching Colour Selection reads one image layer: select a layer inside the group, or an image layer.", "warning");
      return undefined;
    }
    return activeNode;
  }

  /** @returns The selection options currently set in the options bar. */
  private readOptions(): SelectionOptions {
    const contiguousInput = this.optionsBar.querySelector<HTMLInputElement>("#select-contiguous");
    const transparentInput = this.optionsBar.querySelector<HTMLInputElement>("#select-include-transparent");
    return {
      fillOptions: {
        tolerance: readWholeNumberInput(this.optionsBar.querySelector("#select-tolerance"), 0, MAX_FILL_TOLERANCE, DEFAULT_SELECT_TOLERANCE),
        contiguous: contiguousInput?.checked ?? true,
        edgeBlend: readWholeNumberInput(this.optionsBar.querySelector("#select-edge-blend"), 0, MAX_EDGE_BLEND, 0),
      },
      featherRadius: readWholeNumberInput(this.optionsBar.querySelector("#select-feather"), 0, MAX_FEATHER_RADIUS_PX, 0),
      includeTransparentPixels: transparentInput?.checked ?? true,
      combineMode: this.readCombineMode(),
    };
  }

  /** @returns The combine mode whose options-bar button is pressed. */
  private readCombineMode(): SelectionCombineMode {
    const pressedButton = this.optionsBar.querySelector<HTMLElement>("[data-select-mode].selected");
    const mode = pressedButton?.dataset.selectMode;
    return mode === "add" || mode === "subtract" || mode === "intersect" ? mode : "replace";
  }

  /** Makes the New / Add / Subtract / Intersect buttons act as one radio group. */
  private bindCombineModeButtons(): void {
    const modeButtons = [...this.optionsBar.querySelectorAll<HTMLElement>("[data-select-mode]")];
    for (const modeButton of modeButtons) {
      modeButton.addEventListener("click", () => {
        for (const otherButton of modeButtons) {
          otherButton.classList.toggle("selected", otherButton === modeButton);
        }
      });
    }
  }
}
