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
  findNearestMatchingPixel,
  formatHexColor,
  mapDocumentPointToSourcePixel,
  parseHexColor,
  readPixelColor,
  type RgbaColor,
  type RgbaImage,
  MAX_EDGE_BLEND,
  MAX_FEATHER_RADIUS_PX,
  MAX_FILL_TOLERANCE,
  type FillOptions,
} from "../document/flood-fill";
import { isLayerEffectivelyVisible } from "../document/layer-operations";
import {
  combineSelections,
  bridgeSelectionGaps,
  MAX_BRIDGE_GAP_PX,
  createFullCanvasSelection,
  createSelectionFromCoverage,
  featherSelection,
  invertSelection,
  limitMaskByAlpha,
  mapCanvasMaskToLayer,
  mapLayerMaskToCanvas,
  resolveCombineMode,
  type SelectionCombineMode,
  type SelectionMask,
} from "../document/selection-mask";
import type { WebGLRenderer } from "../render/webgl-renderer";
import { readWholeNumberInput } from "./form-inputs";
import type { StatusMessageKind } from "./status-bar";
import type { ToolKind } from "./tool-state";

/** Tolerance used when the input holds no usable number. */
const DEFAULT_SELECT_TOLERANCE = 32;

/** "Close gaps" when the input holds no usable number (Andrew's choice: 1 px). */
const DEFAULT_CLOSE_GAPS_PX = 1;

/** Settings shared by the colour-based selection tools. */
export interface SelectionOptions {
  readonly fillOptions: FillOptions;
  readonly featherRadius: number;
  readonly includeTransparentPixels: boolean;
  readonly combineMode: SelectionCombineMode;
  /** "Close gaps": widest gap (canvas pixels) filled between the selection and an added piece; 0 = off. */
  readonly closeGapsPx: number;
}

/** Modifier keys held during a selection gesture. */
export interface SelectionModifiers {
  readonly isShiftHeld: boolean;
  readonly isAltHeld: boolean;
}

/** What a Shaped Select or Brush Select gesture hands over with its mask. */
export interface ShapeCommitRequest {
  /** Where the gesture started: the colour matched by default. */
  readonly samplePoint: Point;
  /** Where a contiguous colour match starts (shape centre for rectangles and ellipses). */
  readonly seedPoint: Point;
  readonly modifiers: SelectionModifiers;
  /** Selector of the tool's "Only a colour" checkbox. */
  readonly colourLimitInputId: string;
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
    // Choosing a swatch colour means "match this colour".
    optionsBar.querySelector<HTMLInputElement>("#select-limit-color")?.addEventListener("change", () => {
      const sourceChoice = optionsBar.querySelector<HTMLSelectElement>("#select-color-source");
      if (sourceChoice) {
        sourceChoice.value = "swatch";
      }
    });
    for (const limitCheckbox of optionsBar.querySelectorAll<HTMLInputElement>("#shape-color-limit, #brush-color-limit")) {
      limitCheckbox.addEventListener("change", () => this.syncColourFields(this.lastTool));
    }
  }

  /** Tool the options bar was last shown for. */
  private lastTool: ToolKind = "move";

  /**
   * Shows the colour-matching fields where they apply: always for Matching
   * Colour Selection and Quick Select, and for Shaped Select and Brush Select only while
   * their "Only a colour" box is ticked.
   * @param tool - The active tool.
   */
  syncColourFields(tool: ToolKind): void {
    this.lastTool = tool;
    const isLimitTicked = (selector: string): boolean => this.optionsBar.querySelector<HTMLInputElement>(selector)?.checked ?? false;
    const usesShapeLimit =
      (tool === "shape-select" && isLimitTicked("#shape-color-limit")) || (tool === "brush-select" && isLimitTicked("#brush-color-limit"));
    const colourFields = this.optionsBar.querySelector<HTMLElement>("#select-color-fields");
    if (colourFields) {
      colourFields.hidden = !(tool === "color-select" || tool === "quick-select" || usesShapeLimit);
    }
    const colourSourceFields = this.optionsBar.querySelector<HTMLElement>("#select-color-source-fields");
    if (colourSourceFields) {
      colourSourceFields.hidden = !usesShapeLimit;
    }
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
      const canvasMask = mapLayerMaskToCanvas(layer, sourceMask, document.widthPx, document.heightPx);
      this.featherAndCombine(canvasMask, document, options, modifiers);
    } catch (error) {
      this.reportStatus(`Selection failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * Shaped Select and Brush Select: takes the gesture's canvas mask, limits it
   * to one colour when that tool's "Only a colour" box is ticked, then
   * feathers it and merges it with the current selection.
   * @param shapeMask - Canvas-sized mask of the shape or brush stroke (0..255).
   * @param request - Where the gesture started and which colour-limit box applies.
   */
  commitShapeMask(shapeMask: Uint8Array, request: ShapeCommitRequest): void {
    const document = this.store.getDocument();
    try {
      const options = this.readOptions();
      const isColourLimited = this.optionsBar.querySelector<HTMLInputElement>(request.colourLimitInputId)?.checked ?? false;
      const pieceMask = isColourLimited
        ? this.limitShapeToColour(shapeMask, request, options, document)
        : this.limitShapeToVisiblePixels(shapeMask, options, document);
      if (pieceMask) {
        this.featherAndCombine(pieceMask, document, options, request.modifiers);
      }
    } catch (error) {
      this.reportStatus(`Selection failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * Ctrl+click with Shaped Select or Brush Select: puts the active layer's
   * colour under the pointer into the "Only a colour" swatch and makes the
   * swatch the colour to match.
   * @param documentPoint - Click position in document pixels.
   */
  pickLimitColourAt(documentPoint: Point): void {
    const layer = this.findSampleLayer(this.store.getDocument());
    const sourcePixel = layer ? mapDocumentPointToSourcePixel(layer, documentPoint) : null;
    const layerImage = layer && sourcePixel ? this.renderer.readPixelSource(layer.pixelSourceId) : null;
    if (!sourcePixel || !layerImage) {
      this.reportStatus("Ctrl+click inside the selected layer to pick a colour.", "warning");
      return;
    }
    const pickedColour = readPixelColor(layerImage, sourcePixel);
    const swatch = this.optionsBar.querySelector<HTMLInputElement>("#select-limit-color");
    if (swatch) {
      swatch.value = formatHexColor(pickedColour);
      swatch.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const sourceChoice = this.optionsBar.querySelector<HTMLSelectElement>("#select-color-source");
    if (sourceChoice) {
      sourceChoice.value = "swatch";
    }
    this.reportStatus(`Picked ${formatHexColor(pickedColour)} to match.`);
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
      this.reportStatus(`Invert failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * Quick Select: shows a stroke's piece merged with the selection the stroke
   * started from. Called on every frame of the stroke with the same
   * coalesce key, so the whole stroke is one undo step.
   * @param baseSelection - Selection when the stroke started.
   * @param piece - Everything the stroke has picked so far (null = nothing).
   * @param combineMode - Mode resolved when the stroke started.
   * @param options - Options read when the stroke started.
   * @param coalesceKey - Unique per stroke.
   * @param isFinal - True on release: also fills Close gaps between the stroke and the selection it was added to
   *   (skipped while dragging, where it would cost a full pass over the overlap every frame).
   */
  applyStrokePiece(
    baseSelection: SelectionMask | null,
    piece: SelectionMask | null,
    combineMode: SelectionCombineMode,
    options: SelectionOptions,
    coalesceKey: string,
    isFinal: boolean,
  ): void {
    const document = this.store.getDocument();
    const featheredPiece = featherSelection(piece, options.featherRadius, document.widthPx, document.heightPx);
    const combined = combineSelections(baseSelection, featheredPiece, combineMode);
    const result =
      isFinal && combineMode === "add"
        ? bridgeSelectionGaps(combined, baseSelection, featheredPiece, options.closeGapsPx, document.widthPx, document.heightPx)
        : combined;
    this.applySelection(result, coalesceKey);
  }

  /**
   * The active layer and its pixels, for tools that sample colour.
   * @returns Both, or null when there is no visible image layer (reason shown).
   */
  readSampleSource(): { readonly layer: ImageLayer; readonly layerImage: RgbaImage } | null {
    const layer = this.findSampleLayer(this.store.getDocument());
    const layerImage = layer ? this.renderer.readPixelSource(layer.pixelSourceId) : null;
    return layer && layerImage ? { layer, layerImage } : null;
  }

  /**
   * Stores the new selection as one undo step (no step when nothing changes).
   * @param coalesceKey - Optional: consecutive changes with the same key share one undo step.
   */
  private applySelection(selection: SelectionMask | null, coalesceKey?: string): void {
    this.store.applyChange((document) => (document.selection === selection ? document : { ...document, selection }), { coalesceKey });
  }

  /**
   * Feathers a canvas mask (radius in canvas pixels, whatever the layer's
   * scale), merges it with the current selection and stores the result.
   */
  private featherAndCombine(canvasMask: Uint8Array, document: ImageDocument, options: SelectionOptions, modifiers: SelectionModifiers): void {
    const canvasRect = { x: 0, y: 0, width: document.widthPx, height: document.heightPx };
    const coverage = computeFillCoverage(canvasMask, document.widthPx, canvasRect, options.featherRadius);
    const piece = coverage ? createSelectionFromCoverage(coverage) : null;
    const combineMode = resolveCombineMode(options.combineMode, modifiers.isShiftHeld, modifiers.isAltHeld);
    const combined = combineSelections(document.selection, piece, combineMode);
    // Adding next to the selection also fills the thin gap between them (Close gaps).
    const result =
      combineMode === "add"
        ? bridgeSelectionGaps(combined, document.selection, piece, options.closeGapsPx, document.widthPx, document.heightPx)
        : combined;
    this.applySelection(result);
  }

  /**
   * "Only a colour": keeps the pixels inside the shape whose colour (on the
   * active layer) matches the chosen colour. With Contiguous on, only those
   * connected to the start point, or to the matching pixel nearest it when
   * the start point lies outside the shape.
   * @returns The limited canvas mask, or null when it cannot be computed (reason shown).
   */
  private limitShapeToColour(shapeMask: Uint8Array, request: ShapeCommitRequest, options: SelectionOptions, document: ImageDocument): Uint8Array | null {
    const layer = this.findSampleLayer(document);
    const layerImage = layer ? this.renderer.readPixelSource(layer.pixelSourceId) : null;
    if (!layer || !layerImage) {
      return null;
    }
    const targetColor = this.readLimitColour(layer, layerImage, request.samplePoint);
    if (!targetColor) {
      this.reportStatus("Start inside the selected layer, or Ctrl+click it to pick the colour to match.", "warning");
      return null;
    }
    const region = computeFillRegion(layer);
    const allowedMask = mapCanvasMaskToLayer(layer, shapeMask, document.widthPx, document.heightPx);
    const preferredSeed = mapDocumentPointToSourcePixel(layer, request.seedPoint) ?? { x: region.x, y: region.y };
    const seedPixel = options.fillOptions.contiguous
      ? findNearestMatchingPixel(layerImage, region, allowedMask, targetColor, options.fillOptions.tolerance, preferredSeed)
      : preferredSeed;
    if (!seedPixel) {
      return new Uint8Array(shapeMask.length);
    }
    const sourceMask = computeFillMask(layerImage, region, seedPixel, options.fillOptions, { allowedMask, targetColor });
    if (!options.includeTransparentPixels) {
      limitMaskByAlpha(sourceMask, layerImage.pixels);
    }
    return mapLayerMaskToCanvas(layer, sourceMask, document.widthPx, document.heightPx);
  }

  /**
   * Plain shape: with "Transparent pixels" off, the shape is scaled by the
   * active layer's alpha. Without an image layer to read, the shape is used as is.
   */
  private limitShapeToVisiblePixels(shapeMask: Uint8Array, options: SelectionOptions, document: ImageDocument): Uint8Array {
    if (options.includeTransparentPixels) {
      return shapeMask;
    }
    const alphaLimit = this.buildActiveLayerAlphaLimit(document);
    if (alphaLimit) {
      for (let pixelIndex = 0; pixelIndex < shapeMask.length; pixelIndex += 1) {
        shapeMask[pixelIndex] = Math.round((shapeMask[pixelIndex]! * alphaLimit[pixelIndex]!) / 255);
      }
    }
    return shapeMask;
  }

  /**
   * The colour "Only a colour" matches: the swatch when "Swatch colour" is
   * chosen, otherwise the active layer's colour under the start point.
   * @returns The colour, or null when the start point is outside the layer.
   */
  private readLimitColour(layer: ImageLayer, layerImage: RgbaImage, samplePoint: Point): RgbaColor | null {
    const sourceChoice = this.optionsBar.querySelector<HTMLSelectElement>("#select-color-source")?.value;
    const swatch = this.optionsBar.querySelector<HTMLInputElement>("#select-limit-color");
    if (sourceChoice === "swatch" && swatch) {
      return parseHexColor(swatch.value);
    }
    const samplePixel = mapDocumentPointToSourcePixel(layer, samplePoint);
    return samplePixel ? readPixelColor(layerImage, samplePixel) : null;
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
  readOptions(): SelectionOptions {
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
      closeGapsPx: readWholeNumberInput(this.optionsBar.querySelector("#select-close-gaps"), 0, MAX_BRIDGE_GAP_PX, DEFAULT_CLOSE_GAPS_PX),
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

/** @returns A readable message for anything thrown. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
