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
  type ImageDocument,
} from "./document/document-model";
import { addLayerOnTop, resetLayerTransform } from "./document/layer-operations";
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
import { ToolState, type CropTarget, type ToolKind, type TransformMode } from "./ui/tool-state";
import { cropCanvasToRect } from "./document/crop-operations";
import { ViewportController, isTextEntryTarget, type ViewportElements } from "./ui/viewport-controller";

/** All DOM elements the app needs. */
export interface AppElements {
  readonly toolbar: HTMLElement;
  /** Row under the toolbar holding the active tool's options. */
  readonly optionsBar: HTMLElement;
  readonly viewport: ViewportElements;
  readonly layerPanel: LayerPanelElements;
  readonly assetPanel: AssetPanelElements;
  readonly statusBar: HTMLElement;
}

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
    this.attachToolbarHandlers(elements.optionsBar);
    this.toolState.subscribe(() => {
      this.ensureCanvasCropBox();
      this.syncToolButtons(elements.toolbar, elements.optionsBar);
    });
    this.syncToolButtons(elements.toolbar, elements.optionsBar);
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

  /** When the Crop tool targets the canvas, starts the crop box at the current canvas bounds. */
  private ensureCanvasCropBox(): void {
    const isCroppingCanvas = this.toolState.getTool() === "crop" && this.toolState.getCropTarget() === "canvas";
    if (isCroppingCanvas && !this.toolState.getPendingCanvasCrop()) {
      const document = this.store.getDocument();
      this.toolState.setPendingCanvasCrop({ x: 0, y: 0, width: document.widthPx, height: document.heightPx });
    }
  }

  /** Crops (or extends) the canvas to the crop box as one undo step. */
  private applyCanvasCrop(): void {
    const cropRect = this.toolState.getPendingCanvasCrop();
    if (!cropRect) {
      return;
    }
    this.store.applyChange((document) => cropCanvasToRect(document, cropRect));
    // Restart the box at the new bounds so the user can keep refining.
    this.toolState.setPendingCanvasCrop(null);
    this.ensureCanvasCropBox();
    this.viewport.zoomToFit();
  }

  /** Discards changes to the crop box. */
  private cancelCanvasCrop(): void {
    this.toolState.setPendingCanvasCrop(null);
    this.ensureCanvasCropBox();
  }

  /**
   * Highlights the active tool, mode and crop target, and shows each tool's
   * options only while that tool is active.
   */
  private syncToolButtons(toolbar: HTMLElement, optionsBar: HTMLElement): void {
    const activeTool = this.toolState.getTool();
    const activeMode = this.toolState.getTransformMode();
    const activeCropTarget = this.toolState.getCropTarget();
    for (const targetButton of optionsBar.querySelectorAll<HTMLElement>("[data-crop-target]")) {
      targetButton.classList.toggle("selected", targetButton.dataset.cropTarget === activeCropTarget);
    }
    const optionsHint = optionsBar.querySelector<HTMLElement>("#options-hint");
    if (optionsHint) {
      optionsHint.hidden = activeTool !== "move";
    }
    const cropOptions = optionsBar.querySelector<HTMLElement>("#crop-options");
    if (cropOptions) {
      cropOptions.hidden = activeTool !== "crop";
    }
    for (const canvasOnlyControl of optionsBar.querySelectorAll<HTMLButtonElement>("[data-canvas-crop-only]")) {
      canvasOnlyControl.hidden = activeCropTarget !== "canvas";
    }
    for (const toolButton of toolbar.querySelectorAll<HTMLElement>("[data-tool]")) {
      toolButton.classList.toggle("selected", toolButton.dataset.tool === activeTool);
    }
    for (const modeButton of optionsBar.querySelectorAll<HTMLElement>("[data-transform-mode]")) {
      modeButton.classList.toggle("selected", modeButton.dataset.transformMode === activeMode);
    }
    const transformOptions = optionsBar.querySelector<HTMLElement>("#transform-options");
    if (transformOptions) {
      transformOptions.hidden = activeTool !== "transform";
    }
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
    this.pixelSourceSequence += 1;
    const pixelSourceId = `source-${this.pixelSourceSequence}`;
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

  /** Connects buttons in a bar (by data-action, data-tool, data-transform-mode, data-crop-target) to commands. */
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
      "apply-crop": () => this.applyCanvasCrop(),
      "cancel-crop": () => this.cancelCanvasCrop(),
    };
    toolbar.addEventListener("click", (event) => {
      const clickedElement = event.target as HTMLElement;
      const toolName = clickedElement.closest<HTMLElement>("[data-tool]")?.dataset.tool;
      const modeName = clickedElement.closest<HTMLElement>("[data-transform-mode]")?.dataset.transformMode;
      const cropTargetName = clickedElement.closest<HTMLElement>("[data-crop-target]")?.dataset.cropTarget;
      if (cropTargetName) {
        this.toolState.setCropTarget(cropTargetName as CropTarget);
        return;
      }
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

  /** Global shortcuts: Ctrl+N/O/E, Ctrl+0/1, Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y, Delete, V (move), T or Ctrl+T (transform), C (crop), Enter/Esc (apply/cancel crop). */
  private attachKeyboardShortcuts(): void {
    window.addEventListener("keydown", (event) => {
      if (isTextEntryTarget(event.target)) {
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

        "Ctrl+t": () => this.toolState.setTool("transform"),
      };
      // Enter / Esc belong to the Crop tool only, so they keep their normal meaning elsewhere.
      if (this.toolState.getTool() === "crop") {
        shortcuts.enter = () => this.applyCanvasCrop();
        shortcuts.escape = () => this.cancelCanvasCrop();
      }
      const shortcut = shortcuts[shortcutKey];
      if (shortcut) {
        event.preventDefault();
        shortcut();
      }
    });
  }
}

/**
 * @param error - Anything thrown.
 * @returns A readable message.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
