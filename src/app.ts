/**
 * Application controller. Wires the document store, renderer, viewport,
 * panels and file access together, and implements the user-level commands
 * (new, import, export). This is the only module that knows about all the
 * others; each of them only knows the store and its own DOM.
 */
import { DocumentStore } from "./document/document-store";
import {
  createEmptyDocument,
  createImageLayer,
  findLayerById,
  type ImageDocument,
  type ImageLayer,
} from "./document/document-model";
import { addLayerOnTop, insertLayerAbove, replaceLayerPixelSource, resetLayerTransform } from "./document/layer-operations";
import {
  MAX_FILL_TOLERANCE,
  computeFillMask,
  computeFillRegion,
  MAX_EDGE_BLEND,
  MAX_FEATHER_RADIUS_PX,
  computeFillCoverage,
  createImageFromCoverage,
  mapDocumentPointToSourcePixel,
  paintCoverageOverImage,
  readPixelColor,
  parseHexColor,
  type FillOptions,
  type RgbaColor,
} from "./document/flood-fill";
import { AppSettings, bindSettingsDialog } from "./ui/app-settings";
import { decodeImageBytes, getFileStem } from "./io/image-decoder";
import { encodePngRgba8 } from "./io/png-encoder";
import { createFileAccess, readBrowserFiles, type FileAccess, type PickedFile } from "./platform/file-access";
import { confirmDestructiveAction } from "./platform/confirm-dialog";
import { WebGLRenderer } from "./render/webgl-renderer";
import { LayerPanel, type LayerPanelElements } from "./ui/layer-panel";
import { StatusBar } from "./ui/status-bar";
import { AssetPanel, type AssetPanelElements } from "./ui/asset-panel";
import { createAssetLibrarySource, type AssetEntry } from "./platform/asset-library-source";
import type { Point } from "./document/geometry";
import { ToolState, type ToolKind, type TransformMode } from "./ui/tool-state";
import { computeVisibleLayersRegion, cropCanvasToRect } from "./document/crop-operations";
import { CanvasSizeDialog } from "./ui/canvas-size-dialog";
import { ViewportController, isKeyboardOwnedByControl, type ViewportElements } from "./ui/viewport-controller";

/** All DOM elements the app needs. */
export interface AppElements {
  readonly toolbar: HTMLElement;
  /** Vertical bar of tool buttons on the left. */
  readonly toolBar: HTMLElement;
  /** Row under the toolbar holding the active tool's options. */
  readonly optionsBar: HTMLElement;
  readonly viewport: ViewportElements;
  readonly layerPanel: LayerPanelElements;
  readonly assetPanel: AssetPanelElements;
  readonly statusBar: HTMLElement;
  readonly canvasSizeDialog: HTMLDialogElement;
  readonly settingsDialog: HTMLDialogElement;
}

/** Tolerance used when the field is empty or not a number (Photoshop's default). */
const DEFAULT_FILL_TOLERANCE = 32;

const PNG_FILE_TYPE = { label: "PNG image", extension: "png", mimeType: "image/png" } as const;

export class PhotoshopLiteApp {
  private readonly store = new DocumentStore(createEmptyDocument());
  private readonly renderer: WebGLRenderer;
  private readonly fileAccess: FileAccess = createFileAccess();
  private readonly viewport: ViewportController;
  private readonly layerPanel: LayerPanel;
  private readonly statusBar: StatusBar;
  private readonly assetPanel: AssetPanel;
  private readonly toolState = new ToolState();
  private readonly canvasSizeDialog: CanvasSizeDialog;
  private readonly settings = new AppSettings();
  private readonly openSettingsDialog: () => void;
  private readonly optionsBar: HTMLElement;
  private pixelSourceSequence = 0;
  private importBatchSequence = 0;
  private readonly undoButton: HTMLButtonElement | null;
  private readonly redoButton: HTMLButtonElement | null;
  /** Imports run one at a time so only one decoded image is in memory at once. */
  private importQueue: Promise<void> = Promise.resolve();
  private isExporting = false;

  /**
   * @param elements - DOM elements.
   * @throws If WebGL2 cannot be initialised.
   */
  constructor(elements: AppElements) {
    this.renderer = new WebGLRenderer(elements.viewport.canvas);
    this.statusBar = new StatusBar(elements.statusBar);
    this.layerPanel = new LayerPanel(elements.layerPanel, this.store);
    this.viewport = new ViewportController(elements.viewport, this.store, this.renderer, this.toolState, (droppedFiles) =>
      this.enqueueImport(() => readBrowserFiles(droppedFiles)),
    );

    this.assetPanel = new AssetPanel(elements.assetPanel, createAssetLibrarySource(), this.renderer.maxTextureSize, (entry) =>
      void this.importAsset(entry, null),
    );
    this.viewport.setAssetDropHandler((assetIndex, dropPoint) => {
      const entry = this.assetPanel.getAssetByIndex(assetIndex);
      if (entry) {
        void this.importAsset(entry, dropPoint);
      }
    });

    this.store.subscribe((document) => this.handleDocumentChanged(document));
    this.viewport.onViewChanged(() => this.refreshStatus());
    this.undoButton = elements.toolbar.querySelector<HTMLButtonElement>('[data-action="undo"]');
    this.redoButton = elements.toolbar.querySelector<HTMLButtonElement>('[data-action="redo"]');
    this.attachToolbarHandlers(elements.toolbar);
    this.attachToolbarHandlers(elements.toolBar);
    this.attachToolbarHandlers(elements.optionsBar);
    this.canvasSizeDialog = new CanvasSizeDialog(elements.canvasSizeDialog);
    this.openSettingsDialog = bindSettingsDialog(elements.settingsDialog, this.settings);
    this.optionsBar = elements.optionsBar;
    this.viewport.setFillHandler((documentPoint) => this.fillActiveLayerAt(documentPoint));
    this.toolState.subscribe(() => this.syncToolButtons(elements.toolBar, elements.optionsBar));
    this.syncToolButtons(elements.toolBar, elements.optionsBar);
    this.attachKeyboardShortcuts();

    this.viewport.zoomToFit();
    this.handleDocumentChanged(this.store.getDocument());
    if (this.renderer.exportPrecision === "byte") {
      this.statusBar.showMessage("This GPU lacks float render targets: semi-transparent export colours may be slightly rounded.", "warning");
    }
  }

  /** Reacts to every document change: frees unused pixels, redraws, refreshes panels. */
  private handleDocumentChanged(document: ImageDocument): void {
    // Keep textures that undo/redo may still need; free everything else.
    this.renderer.releaseUnreferencedSources(this.store.collectAllReferencedPixelSources());
    this.syncHistoryButtons();
    this.layerPanel.render(document);
    this.viewport.requestRender();
    this.refreshStatus();
  }

  /**
   * Opens the Canvas Size dialog and applies its result as one undo step.
   * "Crop to visible content" looks at every visible layer, including parts
   * that hang past the current canvas edge.
   */
  private async openCanvasSizeDialog(): Promise<void> {
    const document = this.store.getDocument();
    const searchRegion = computeVisibleLayersRegion(document);
    const visibleBounds = searchRegion ? this.renderer.findVisibleContentBounds(document, searchRegion) : null;
    const cropRect = await this.canvasSizeDialog.open(document, visibleBounds);
    if (!cropRect) {
      return;
    }
    this.store.applyChange((currentDocument) => cropCanvasToRect(currentDocument, cropRect));
    this.viewport.zoomToFit();
  }

  /**
   * Highlights the active tool and mode, and shows each tool's
   * options only while that tool is active.
   */
  private syncToolButtons(toolBar: HTMLElement, optionsBar: HTMLElement): void {
    const activeTool = this.toolState.getTool();
    const activeMode = this.toolState.getTransformMode();
    const optionsHint = optionsBar.querySelector<HTMLElement>("#options-hint");
    if (optionsHint) {
      optionsHint.hidden = activeTool !== "move";
    }
    const cropOptions = optionsBar.querySelector<HTMLElement>("#crop-options");
    if (cropOptions) {
      cropOptions.hidden = activeTool !== "crop";
    }
    for (const toolButton of toolBar.querySelectorAll<HTMLElement>("[data-tool]")) {
      toolButton.classList.toggle("selected", toolButton.dataset.tool === activeTool);
    }
    for (const modeButton of optionsBar.querySelectorAll<HTMLElement>("[data-transform-mode]")) {
      modeButton.classList.toggle("selected", modeButton.dataset.transformMode === activeMode);
    }
    const fillOptions = optionsBar.querySelector<HTMLElement>("#fill-options");
    if (fillOptions) {
      fillOptions.hidden = activeTool !== "fill";
    }
    const transformOptions = optionsBar.querySelector<HTMLElement>("#transform-options");
    if (transformOptions) {
      transformOptions.hidden = activeTool !== "transform";
    }
  }

  /**
   * Paint Bucket click. Compares colours on the active layer only and changes
   * only that layer: either its own pixels or, when the setting is on, a new
   * layer placed just above it with the same placement and crop. One undo step.
   * @param documentPoint - Click position in document pixels.
   */
  private fillActiveLayerAt(documentPoint: Point): void {
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (!activeLayer || !activeLayer.visible) {
      this.statusBar.showMessage("Select a visible layer to fill.", "warning");
      return;
    }
    const seedPixel = mapDocumentPointToSourcePixel(activeLayer, documentPoint);
    if (!seedPixel) {
      this.statusBar.showMessage("Click inside the selected layer to fill it.", "warning");
      return;
    }
    try {
      const layerImage = this.renderer.readPixelSource(activeLayer.pixelSourceId);
      if (!layerImage) {
        return;
      }
      const { fillColor, fillOptions, featherRadius } = this.readFillOptions();
      const fillRegion = computeFillRegion(activeLayer);
      const fillMask = computeFillMask(layerImage, fillRegion, seedPixel, fillOptions);
      const fillCoverage = computeFillCoverage(fillMask, layerImage.width, fillRegion, featherRadius);
      if (!fillCoverage) {
        return;
      }
      const fillPaint = { color: fillColor, targetColor: readPixelColor(layerImage, seedPixel), tolerance: fillOptions.tolerance };
      const pixelSourceId = this.allocatePixelSourceId();
      if (this.settings.get().fillCreatesNewLayer) {
        const fillPixels = createImageFromCoverage(layerImage, fillCoverage, fillPaint);
        this.renderer.uploadRgbaBytes(pixelSourceId, layerImage.width, layerImage.height, fillPixels);
        const fillLayer = this.createFillLayer(activeLayer, pixelSourceId);
        this.store.applyChange((currentDocument) => insertLayerAbove(currentDocument, fillLayer, activeLayer.id));
      } else {
        const filledPixels = paintCoverageOverImage(layerImage, fillCoverage, fillPaint);
        this.renderer.uploadRgbaBytes(pixelSourceId, layerImage.width, layerImage.height, filledPixels);
        this.store.applyChange((currentDocument) => replaceLayerPixelSource(currentDocument, activeLayer.id, pixelSourceId));
      }
    } catch (error) {
      this.statusBar.showMessage(`Fill failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * A new layer that lines up pixel for pixel with the layer it was filled from.
   * @param sourceLayer - Layer whose placement and crop to copy.
   * @param pixelSourceId - Pixels holding only the filled area.
   * @returns The new layer.
   */
  private createFillLayer(sourceLayer: ImageLayer, pixelSourceId: string): ImageLayer {
    const freshLayer = createImageLayer({
      name: `${sourceLayer.name} fill`,
      pixelSourceId,
      sourceWidth: sourceLayer.sourceWidth,
      sourceHeight: sourceLayer.sourceHeight,
      positionX: 0,
      positionY: 0,
    });
    return { ...freshLayer, sourceCrop: sourceLayer.sourceCrop, cornerQuad: sourceLayer.cornerQuad };
  }

  /**
   * Reads the Paint Bucket options from the options bar.
   * @returns Fill colour, mask options (tolerance, contiguous, edge blend) and feather radius in source pixels.
   */
  private readFillOptions(): { fillColor: RgbaColor; fillOptions: FillOptions; featherRadius: number } {
    const colorInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-color");
    const contiguousInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-contiguous");
    return {
      fillColor: parseHexColor(colorInput?.value ?? "#000000"),
      fillOptions: {
        tolerance: readWholeNumberInput(this.optionsBar.querySelector("#fill-tolerance"), 0, MAX_FILL_TOLERANCE, DEFAULT_FILL_TOLERANCE),
        contiguous: contiguousInput?.checked ?? true,
        edgeBlend: readWholeNumberInput(this.optionsBar.querySelector("#fill-edge-blend"), 0, MAX_EDGE_BLEND, 0),
      },
      featherRadius: readWholeNumberInput(this.optionsBar.querySelector("#fill-feather"), 0, MAX_FEATHER_RADIUS_PX, 0),
    };
  }

  /** @returns A new, unused pixel source id. */
  private allocatePixelSourceId(): string {
    this.pixelSourceSequence += 1;
    return `source-${this.pixelSourceSequence}`;
  }

  /** Puts the active layer back to its original size and orientation. */
  private resetActiveLayerTransform(): void {
    this.store.applyChange((document) =>
      document.activeLayerId ? resetLayerTransform(document, document.activeLayerId) : document,
    );
  }

  /** Enables or disables the Undo and Redo buttons to match the history. */
  private syncHistoryButtons(): void {
    if (this.undoButton) {
      this.undoButton.disabled = !this.store.canUndo();
    }
    if (this.redoButton) {
      this.redoButton.disabled = !this.store.canRedo();
    }
  }

  /** Updates the status bar summary. */
  private refreshStatus(): void {
    this.statusBar.update(this.store.getDocument(), this.viewport.getView(), this.renderer.getPixelMemoryBytes());
  }

  /** Discards the current document after confirmation. */
  async startNewDocument(): Promise<void> {
    const layerCount = this.store.getDocument().layers.length;
    if (layerCount > 0) {
      const confirmed = await confirmDestructiveAction(
        `Discard the current document and its ${layerCount} layer(s)? This clears undo history and cannot be undone.`,
        "New document",
      );
      if (!confirmed) {
        return;
      }
    }
    // History is cleared too, which frees every texture it was holding.
    this.store.resetWithDocument(createEmptyDocument());
    this.viewport.zoomToFit();
    this.statusBar.showMessage("New document.");
  }

  /** Opens the import dialog and adds each chosen image as a layer. */
  importViaDialog(): Promise<void> {
    return this.enqueueImport(() => this.fileAccess.pickImagesToImport());
  }

  /**
   * Adds a library asset as a new layer.
   * @param entry - Asset to add.
   * @param placementCentre - Where to centre it (drop point), or null for the canvas centre.
   */
  importAsset(entry: AssetEntry, placementCentre: Point | null): Promise<void> {
    return this.enqueueImport(async () => [{ name: entry.fileName, bytes: await entry.readBytes() }], placementCentre);
  }

  /**
   * Queues an import so concurrent requests (dialog, drops, assets) run in order.
   * @param obtainFiles - Produces the files to import.
   * @param placementCentre - Where to centre new layers, or null for the canvas centre.
   */
  private enqueueImport(obtainFiles: () => Promise<PickedFile[]>, placementCentre: Point | null = null): Promise<void> {
    this.importQueue = this.importQueue
      .then(async () => this.importFiles(await obtainFiles(), placementCentre))
      .catch((error: unknown) => this.statusBar.showMessage(`Import failed: ${describeError(error)}`, "error"));
    return this.importQueue;
  }

  /**
   * Imports files as new layers, one at a time. A failing file is reported
   * and skipped; the rest still import.
   * @param pickedFiles - Files to import.
   */
  private async importFiles(pickedFiles: readonly PickedFile[], placementCentre: Point | null): Promise<void> {
    // The whole batch (canvas resize + every new layer) is one undo step.
    this.importBatchSequence += 1;
    const importCoalesceKey = `import-${this.importBatchSequence}`;
    const failures: string[] = [];
    const downscaledNames: string[] = [];
    let importedCount = 0;
    for (const pickedFile of pickedFiles) {
      try {
        const wasDownscaled = await this.importSingleFile(pickedFile, importCoalesceKey, placementCentre);
        importedCount += 1;
        if (wasDownscaled) {
          downscaledNames.push(getFileStem(pickedFile.name));
        }
      } catch (error) {
        failures.push(`${getFileStem(pickedFile.name)}: ${describeError(error)}`);
      }
    }
    this.reportImportResult(importedCount, failures, downscaledNames);
  }

  /**
   * Decodes one file, uploads it to the GPU and adds it as the top layer.
   * The first image in an empty document sets the canvas size.
   * @returns True when the image had to be downscaled to fit the GPU.
   */
  private async importSingleFile(pickedFile: PickedFile, coalesceKey: string, placementCentre: Point | null): Promise<boolean> {
    const decoded = await decodeImageBytes(pickedFile.bytes, pickedFile.name, this.renderer.maxTextureSize, {
      vectorLongestSidePx: this.assetPanel.getVectorLongestSidePx(),
    });
    const { bitmap } = decoded;
    // Capture the size now: ImageBitmap.close() resets width/height to 0.
    const sourceWidth = bitmap.width;
    const sourceHeight = bitmap.height;
    const isFirstLayer = this.store.getDocument().layers.length === 0;
    if (isFirstLayer) {
      this.store.applyChange(() => createEmptyDocument(sourceWidth, sourceHeight), { coalesceKey });
    }
    const pixelSourceId = this.allocatePixelSourceId();
    try {
      this.renderer.uploadImageBitmap(pixelSourceId, bitmap);
    } finally {
      // The GPU texture is now the only copy; free the CPU-side pixels.
      bitmap.close();
    }
    const document = this.store.getDocument();
    // The first layer defines the canvas, so it always fills it exactly.
    const useDropPoint = placementCentre !== null && !isFirstLayer;
    const placementX = useDropPoint ? placementCentre.x : document.widthPx / 2;
    const placementY = useDropPoint ? placementCentre.y : document.heightPx / 2;
    const layer = createImageLayer({
      name: getFileStem(pickedFile.name),
      pixelSourceId,
      sourceWidth,
      sourceHeight,
      // Centre on the drop point (or the canvas centre), snapped to whole pixels so it stays crisp.
      positionX: Math.round(placementX - sourceWidth / 2),
      positionY: Math.round(placementY - sourceHeight / 2),
    });
    this.store.applyChange((currentDocument) => addLayerOnTop(currentDocument, layer), { coalesceKey });
    if (isFirstLayer) {
      this.viewport.zoomToFit();
    }
    return decoded.wasDownscaled;
  }

  /** Summarises an import batch in the status bar. */
  private reportImportResult(importedCount: number, failures: readonly string[], downscaledNames: readonly string[]): void {
    if (failures.length > 0) {
      this.statusBar.showMessage(`Imported ${importedCount}; failed: ${failures.join("; ")}`, "error");
    } else if (downscaledNames.length > 0) {
      this.statusBar.showMessage(
        `Imported ${importedCount}. Downscaled to the GPU limit (${this.renderer.maxTextureSize}px): ${downscaledNames.join(", ")}`,
        "warning",
      );
    } else if (importedCount > 0) {
      this.statusBar.showMessage(`Imported ${importedCount} image(s).`);
    }
  }

  /** Renders the composite at full resolution and saves it as PNG with transparency. */
  async exportPng(): Promise<void> {
    const document = this.store.getDocument();
    if (document.layers.length === 0) {
      this.statusBar.showMessage("Nothing to export yet. Import an image first.", "warning");
      return;
    }
    if (this.isExporting) {
      return;
    }
    this.isExporting = true;
    this.statusBar.showMessage("Exporting PNG…");
    try {
      const pngBytes = await this.renderCompositeAsPng(document);
      const savedPath = await this.fileAccess.saveFile("composite.png", PNG_FILE_TYPE, pngBytes);
      this.statusBar.showMessage(savedPath ? `Exported ${savedPath}` : "Export cancelled.");
    } catch (error) {
      this.statusBar.showMessage(`Export failed: ${describeError(error)}`, "error");
    } finally {
      this.isExporting = false;
    }
  }

  /**
   * @param document - Document to render.
   * @returns Encoded PNG bytes of the full composite.
   */
  private async renderCompositeAsPng(document: ImageDocument): Promise<Uint8Array> {
    const straightPixels = this.renderer.renderDocumentToStraightRgba(document);
    return encodePngRgba8(document.widthPx, document.heightPx, straightPixels);
  }

  /** Connects buttons in a bar (by data-action, data-tool, data-transform-mode) to commands. */
  private attachToolbarHandlers(toolbar: HTMLElement): void {
    const actions: Record<string, () => void> = {
      "new-document": () => void this.startNewDocument(),
      "import-images": () => void this.importViaDialog(),
      "export-png": () => void this.exportPng(),
      "zoom-to-fit": () => this.viewport.zoomToFit(),
      "zoom-actual": () => this.viewport.zoomToActualSize(),
      undo: () => this.store.undo(),
      redo: () => this.store.redo(),
      "reset-transform": () => this.resetActiveLayerTransform(),
      "open-canvas-size": () => void this.openCanvasSizeDialog(),
      "open-settings": () => this.openSettingsDialog(),
    };
    toolbar.addEventListener("click", (event) => {
      const clickedElement = event.target as HTMLElement;
      const toolName = clickedElement.closest<HTMLElement>("[data-tool]")?.dataset.tool;
      const modeName = clickedElement.closest<HTMLElement>("[data-transform-mode]")?.dataset.transformMode;
      if (toolName) {
        this.toolState.setTool(toolName as ToolKind);
        return;
      }
      if (modeName) {
        this.toolState.setTransformMode(modeName as TransformMode);
        return;
      }
      const actionName = clickedElement.closest<HTMLElement>("[data-action]")?.dataset.action;
      const action = actionName ? actions[actionName] : undefined;
      action?.();
    });
  }

  /** Global shortcuts: Ctrl+N/O/E, Ctrl+0/1, Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y, Delete, M or V (move), T or Ctrl+T (transform), C (crop), G (paint bucket). */
  private attachKeyboardShortcuts(): void {
    window.addEventListener("keydown", (event) => {
      if (isKeyboardOwnedByControl(event.target)) {
        return;
      }
      const shortcutKey = `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.key.toLowerCase()}`;
      const shortcuts: Record<string, () => void> = {
        "Ctrl+n": () => void this.startNewDocument(),
        "Ctrl+o": () => void this.importViaDialog(),
        "Ctrl+e": () => void this.exportPng(),
        "Ctrl+0": () => this.viewport.zoomToFit(),
        "Ctrl+1": () => this.viewport.zoomToActualSize(),
        "Ctrl+z": () => (event.shiftKey ? this.store.redo() : this.store.undo()),
        "Ctrl+y": () => this.store.redo(),
        delete: () => this.layerPanel.deleteActiveLayer(),
        v: () => this.toolState.setTool("move"),
        t: () => this.toolState.setTool("transform"),
        c: () => this.toolState.setTool("crop"),
        g: () => this.toolState.setTool("fill"),
        m: () => this.toolState.setTool("move"),
        "Ctrl+t": () => this.toolState.setTool("transform"),
      };
      const shortcut = shortcuts[shortcutKey];
      if (shortcut) {
        event.preventDefault();
        shortcut();
      }
    });
  }
}

/**
 * Reads a whole number from a number field, clamped to a range.
 * @param input - Field to read (may be missing).
 * @param minimum - Smallest allowed value.
 * @param maximum - Largest allowed value.
 * @param fallback - Used when the field is missing, empty or not a number.
 * @returns The value.
 */
function readWholeNumberInput(input: HTMLInputElement | null, minimum: number, maximum: number, fallback: number): number {
  const typedValue = Math.round(Number(input?.value));
  if (!input || input.value.trim() === "" || !Number.isFinite(typedValue)) {
    return fallback;
  }
  return Math.min(maximum, Math.max(minimum, typedValue));
}

/**
 * @param error - Anything thrown.
 * @returns A readable message.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
