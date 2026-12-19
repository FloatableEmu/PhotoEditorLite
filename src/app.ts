/**
 * Application controller. Wires the document store, renderer, viewport,
 * panels and file access together, and implements the user-level commands
 * (new, import, export). This is the only module that knows about all the
 * others; each of them only knows the store and its own DOM.
 */
import { DocumentStore, HISTORY_MEMORY_BUDGET_BYTES } from "./document/document-store";
import { createPixelPatch, extractPixelRect, findChangedRect } from "./document/pixel-patch";
import {
  collectReferencedPixelSources,
  countLayersUsingPixelSource,
  createColorLayer,
  createEmptyDocument,
  forEachLayerNode,
  createImageLayer,
  findLayerById,
  type ImageDocument,
  type ImageLayer,
  type LayerNode,
} from "./document/document-model";
import {
  addLayerOnTop,
  computeLayerBounds,
  countDrawableLayers,
  replaceWithMergedLayer,
  resolveMergeSelection,
  createNextLayerName,
  insertLayerAbove,
  isLayerEffectivelyLocked,
  isLayerEffectivelyVisible,
  replaceLayerPixelSource,
  resetLayerTransform,
} from "./document/layer-operations";
import {
  MAX_FILL_TOLERANCE,
  computeFillMask,
  computeFillRegion,
  MAX_EDGE_BLEND,
  MAX_FEATHER_RADIUS_PX,
  computeFillCoverage,
  createImageFromCoverage,
  limitCoverageByMask,
  mapDocumentPointToSourcePixel,
  paintCoverageOverImage,
  readPixelColor,
  parseHexColor,
  type FillOptions,
  type RgbaImage,
  type RgbaColor,
} from "./document/flood-fill";
import { AppSettings, bindSettingsDialog, describeStoredHotkey, type SettingsValues } from "./ui/app-settings";
import { CanvasScrollBars } from "./ui/canvas-scroll-bars";
import { matchesHotkey } from "./ui/hotkey";
import { ColorLibrary } from "./ui/color-library";
import { ColorPopover } from "./ui/color-popover";
import { decodeImageBytes, getFileStem } from "./io/image-decoder";
import { encodePngRgba8 } from "./io/png-encoder";
import { createFileAccess, readBrowserFiles, type FileAccess, type PickedFile, type SaveFileType } from "./platform/file-access";
import { encodeJpeg, flattenOntoBackground } from "./export/jpeg-export";
import {
  buildSvgDocument,
  computeAffineImageTransform,
  copyPixelRegion,
  type SvgLayerEntry,
  type SvgNodeEntry,
} from "./export/svg-export";
import { ExportDialog, type ExportChoice } from "./ui/export-dialog";
import { confirmDestructiveAction } from "./platform/confirm-dialog";
import { WebGLRenderer } from "./render/webgl-renderer";
import { readWholeNumberInput } from "./ui/form-inputs";
import { SelectionController } from "./ui/selection-controller";
import { SelectionInteraction } from "./ui/selection-interaction";
import { QuickSelectInteraction } from "./ui/quick-select-interaction";
import { SelectionCommands } from "./ui/selection-commands";
import { BrushInteraction } from "./ui/brush-interaction";
import { TextInteraction } from "./ui/text-interaction";
import { convertTextLayerToPixels } from "./document/text-layer-operations";
import { mapSelectionToLayer } from "./document/selection-mask";
import { LayerPanel, type LayerPanelElements } from "./ui/layer-panel";
import { StatusBar } from "./ui/status-bar";
import { AssetPanel, type AssetPanelElements } from "./ui/asset-panel";
import { createAssetLibrarySource, type AssetEntry } from "./platform/asset-library-source";
import { getQuadBounds, type Point, type Rect } from "./document/geometry";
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
  /** Canvas scroll bars, each holding one .canvas-scroll-thumb. */
  readonly scrollBars: { readonly horizontal: HTMLElement; readonly vertical: HTMLElement };
  readonly canvasSizeDialog: HTMLDialogElement;
  readonly settingsDialog: HTMLDialogElement;
  readonly exportDialog: HTMLDialogElement;
  /** Shared colour popover (recent colours and palettes). */
  readonly colorPopover: HTMLElement;
}

/** Tolerance used when the field is empty or not a number (Photoshop's default). */
const DEFAULT_FILL_TOLERANCE = 32;

const PNG_FILE_TYPE = { label: "PNG image", extension: "png", mimeType: "image/png" } as const;
const JPEG_FILE_TYPE = { label: "JPG image", extension: "jpg", mimeType: "image/jpeg" } as const;
const SVG_FILE_TYPE = { label: "SVG image", extension: "svg", mimeType: "image/svg+xml" } as const;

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
  private readonly exportDialog: ExportDialog;
  private readonly settings = new AppSettings();
  private readonly colorPopover: ColorPopover;
  private readonly openSettingsDialog: () => void;
  private readonly scrollBars: CanvasScrollBars;
  /** Global keyboard shortcuts, keyed "Ctrl+key" / "key" with the key lower-case. */
  private readonly shortcutActions: Record<string, (event: KeyboardEvent) => void>;
  private readonly optionsBar: HTMLElement;
  private readonly selectionController: SelectionController;
  private readonly selectionCommands: SelectionCommands;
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
    this.store.setPixelPatchTarget(this.renderer);
    this.statusBar = new StatusBar(elements.statusBar);
    this.colorPopover = new ColorPopover(elements.colorPopover, new ColorLibrary());
    this.layerPanel = new LayerPanel(elements.layerPanel, this.store, {
      createBlankLayer: () => this.addBlankLayer(),
      createColorLayer: () => this.addColorLayer(),
      mergeLayers: (selectedIds) => this.mergeLayers(selectedIds),
      convertTextToPixels: (layerId) => this.convertLayerToPixels(layerId),
      showMessage: (message) => this.statusBar.showMessage(message, "warning"),
      openColorChooser: (input, anchor) => this.colorPopover.open(input, anchor),
    });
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
    this.exportDialog = new ExportDialog(elements.exportDialog);
    this.shortcutActions = this.createShortcutActions();
    this.openSettingsDialog = bindSettingsDialog(elements.settingsDialog, this.settings, Object.keys(this.shortcutActions));
    this.scrollBars = new CanvasScrollBars(this.viewport, elements.scrollBars, () => {
      const document = this.store.getDocument();
      return { width: document.widthPx, height: document.heightPx };
    });
    this.statusBar.onWheelModeClick(() => this.toggleWheelMode());
    this.settings.subscribe((values) => this.applyNavigationSettings(values));
    this.applyNavigationSettings(this.settings.get());
    this.optionsBar = elements.optionsBar;
    this.selectionController = new SelectionController(this.store, this.renderer, elements.optionsBar, (message, kind) =>
      this.statusBar.showMessage(message, kind),
    );
    this.viewport.setColorSelectHandler((documentPoint, modifiers) => this.selectionController.selectMatchingColourAt(documentPoint, modifiers));
    this.viewport.addToolInteraction(
      new SelectionInteraction(this.store, this.selectionController, elements.optionsBar, () => this.toolState.getTool()),
    );
    this.viewport.addToolInteraction(
      new QuickSelectInteraction(this.store, this.selectionController, elements.optionsBar, () => this.toolState.getTool()),
    );
    this.selectionCommands = new SelectionCommands(this.store, this.renderer, {
      showMessage: (message, kind) => this.statusBar.showMessage(message, kind),
      allocatePixelSourceId: () => this.allocatePixelSourceId(),
      offerTextConversion: (layerId, action) => void this.offerTextConversion(layerId, action),
      commitLayerPixelEdit: (layer, originalImage, editedPixels, documentChange) =>
        this.commitLayerPixelEdit(layer, originalImage, editedPixels, documentChange),
    });
    this.viewport.setSelectionLiftHandler(() => this.selectionCommands.liftSelectionForTransform());
    // Transform with a selection acts on the selected pixels: they are cut to their own layer first.
    this.toolState.subscribe(() => this.liftSelectionForTransformTool());
    this.viewport.addToolInteraction(
      new BrushInteraction(this.store, this.renderer, elements.optionsBar, () => this.toolState.getTool(), {
        showMessage: (message, kind) => this.statusBar.showMessage(message, kind),
        allocatePixelSourceId: () => this.allocatePixelSourceId(),
        offerTextConversion: (layerId, action) => void this.offerTextConversion(layerId, action),
      }),
    );
    this.viewport.addToolInteraction(
      new TextInteraction(this.store, this.renderer, elements.optionsBar, elements.viewport.container, () => this.toolState.getTool(), {
        showMessage: (message, kind) => this.statusBar.showMessage(message, kind),
        allocatePixelSourceId: () => this.allocatePixelSourceId(),
        requestRender: () => this.viewport.requestRender(),
      }),
    );
    this.attachColorPopover(elements);
    this.viewport.setFillHandler((documentPoint) => this.fillActiveLayerAt(documentPoint));
    this.viewport.setBlockedActionHandler((message) => this.statusBar.showMessage(message, "warning"));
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
    this.releaseUnreferencedPixels();
    this.store.trimHistoryToBudget(
      HISTORY_MEMORY_BUDGET_BYTES,
      () => this.measureHistoryMemoryBytes(),
      () => this.releaseUnreferencedPixels(),
    );
    this.syncHistoryButtons();
    this.layerPanel.render(document);
    this.viewport.requestRender();
    // The scrollable range follows the document size (canvas crop, first import).
    // Optional because the store can report a change while the constructor is still wiring things up.
    this.scrollBars?.update();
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
    // Option groups shared by several tools list them in data-for-tools.
    for (const toolSpecificElement of optionsBar.querySelectorAll<HTMLElement>("[data-for-tools]")) {
      toolSpecificElement.hidden = !(toolSpecificElement.dataset.forTools ?? "").split(" ").includes(activeTool);
    }
    this.selectionController.syncColourFields(activeTool);
  }

  /**
   * Paint Bucket click. Compares colours on the active layer only and changes
   * only that layer: either its own pixels or, when the setting is on, a new
   * layer placed just above it with the same placement and crop. One undo step.
   * @param documentPoint - Click position in document pixels.
   */
  private fillActiveLayerAt(documentPoint: Point): void {
    const document = this.store.getDocument();
    const activeLayer = this.findFillableActiveLayer(document);
    if (!activeLayer) {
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
      const selectionMask = document.selection ? mapSelectionToLayer(activeLayer, document.selection, document.widthPx, document.heightPx) : null;
      if (selectionMask && !selectionMask[seedPixel.y * layerImage.width + seedPixel.x]) {
        this.statusBar.showMessage("Click inside the selected area to fill it, or deselect (Ctrl+D) first.", "warning");
        return;
      }
      // The flood stops at the selection's edge; the soft strength is applied once, after feathering.
      const fillConstraints = selectionMask ? { allowedMask: createHardMask(selectionMask) } : {};
      const fillMask = computeFillMask(layerImage, fillRegion, seedPixel, fillOptions, fillConstraints);
      const fillCoverage = computeFillCoverage(fillMask, layerImage.width, fillRegion, featherRadius);
      if (!fillCoverage) {
        return;
      }
      if (selectionMask) {
        limitCoverageByMask(fillCoverage, selectionMask, layerImage.width);
      }
      const fillPaint = { color: fillColor, targetColor: readPixelColor(layerImage, seedPixel), tolerance: fillOptions.tolerance };
      if (this.settings.get().fillCreatesNewLayer) {
        const pixelSourceId = this.allocatePixelSourceId();
        const fillPixels = createImageFromCoverage(layerImage, fillCoverage, fillPaint);
        this.renderer.uploadRgbaBytes(pixelSourceId, layerImage.width, layerImage.height, fillPixels);
        const fillLayer = this.createFillLayer(activeLayer, pixelSourceId);
        this.store.applyChange((currentDocument) => insertLayerAbove(currentDocument, fillLayer, activeLayer.id));
      } else {
        const filledPixels = paintCoverageOverImage(layerImage, fillCoverage, fillPaint);
        this.commitLayerPixelEdit(activeLayer, layerImage, filledPixels);
      }
    } catch (error) {
      this.statusBar.showMessage(`Fill failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * The Paint Bucket changes the pixels of one visible, unlocked image layer.
   * Shows why when the active layer is not one.
   * @param document - Current document.
   * @returns The layer to fill, or undefined.
   */
  private findFillableActiveLayer(document: ImageDocument): ImageLayer | undefined {
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (!activeLayer || !isLayerEffectivelyVisible(document, activeLayer.id)) {
      this.statusBar.showMessage("Select a visible layer to fill.", "warning");
      return undefined;
    }
    if (activeLayer.kind === "group") {
      this.statusBar.showMessage("The Paint Bucket fills one layer: select a layer inside the group in the Layers panel.", "warning");
      return undefined;
    }
    if (activeLayer.kind === "color") {
      this.statusBar.showMessage("Colour layers have one colour: use Change colour… in the layer menu.", "warning");
      return undefined;
    }
    if (isLayerEffectivelyLocked(document, activeLayer.id)) {
      this.statusBar.showMessage(`"${activeLayer.name}" is locked.`, "warning");
      return undefined;
    }
    // Filling onto a new layer leaves the text layer's pixels alone, so only an in-place fill needs pixels.
    if (activeLayer.text && !this.settings.get().fillCreatesNewLayer) {
      void this.offerTextConversion(activeLayer.id, "fill");
      return undefined;
    }
    return activeLayer;
  }

  /**
   * Asks whether to turn a text layer into plain pixels (one undo step), so
   * a pixel tool can change it. Its text can no longer be edited afterwards.
   * @param layerId - The text layer.
   * @param action - What the user tried, for the question ("paint", "fill"…).
   */
  private async offerTextConversion(layerId: string, action: string): Promise<void> {
    const layer = findLayerById(this.store.getDocument(), layerId);
    if (!layer) {
      return;
    }
    const confirmed = await confirmDestructiveAction(
      `"${layer.name}" is a text layer. To ${action} it, it has to become plain pixels, and its text can no longer be edited.\n\nConvert it to pixels?`,
      "Convert text to pixels",
    );
    if (confirmed) {
      this.convertLayerToPixels(layerId);
    }
  }

  /**
   * Turns a text layer into plain pixels (one undo step).
   * @param layerId - The text layer.
   */
  private convertLayerToPixels(layerId: string): void {
    const layer = findLayerById(this.store.getDocument(), layerId);
    if (layer?.kind !== "image" || !layer.text) {
      return;
    }
    this.store.applyChange((document) => convertTextLayerToPixels(document, layerId));
    this.statusBar.showMessage(`"${layer.name}" is now pixels.`);
  }

  /**
   * Choosing Transform while something is selected cuts the selected pixels
   * to their own layer, so the handles go around just those pixels.
   */
  private liftSelectionForTransformTool(): void {
    if (this.toolState.getTool() === "transform" && this.selectionCommands.hasSelection()) {
      this.selectionCommands.liftSelectionForTransform();
    }
  }

  /**
   * Adds a transparent image layer the size of the canvas just above the
   * active layer (one undo step), ready for the Paint Bucket.
   */
  private addBlankLayer(): void {
    const document = this.store.getDocument();
    const pixelSourceId = this.allocatePixelSourceId();
    try {
      this.renderer.createTransparentPixelSource(pixelSourceId, document.widthPx, document.heightPx);
    } catch (error) {
      this.statusBar.showMessage(`Could not create a layer: ${describeError(error)}`, "error");
      return;
    }
    const blankLayer = createImageLayer({
      name: createNextLayerName(document, "Layer"),
      pixelSourceId,
      sourceWidth: document.widthPx,
      sourceHeight: document.heightPx,
      positionX: 0,
      positionY: 0,
    });
    this.store.applyChange((currentDocument) => insertLayerAbove(currentDocument, blankLayer, currentDocument.activeLayerId));
  }

  /**
   * Adds a live colour layer just above the active layer (one undo step).
   * It starts with the Paint Bucket colour and always covers the whole canvas.
   */
  private addColorLayer(): void {
    const colorInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-color");
    const startColor = parseHexColor(colorInput?.value ?? "#ffffff");
    this.store.applyChange((document) =>
      insertLayerAbove(document, createColorLayer(createNextLayerName(document, "Colour Fill"), startColor), document.activeLayerId),
    );
  }

  /**
   * Merges the selected layers (or the active layer into the one below) into
   * one image layer, as one undo step. The result covers everything the
   * merged layers draw, including parts past the canvas edge. Colour layers
   * and groups are flattened as they look; hidden layers are dropped.
   * Locked layers do not block a merge; the result is unlocked.
   * @param selectedIds - Layers selected in the Layers panel.
   */
  private mergeLayers(selectedIds: readonly string[]): void {
    const document = this.store.getDocument();
    const mergedNodes = resolveMergeSelection(document, selectedIds);
    if (mergedNodes.length < 2) {
      this.statusBar.showMessage("Select two or more layers to merge, or a layer with another layer below it.", "warning");
      return;
    }
    const mergeRegion = this.computeMergeRegion(document, mergedNodes);
    const topNode = mergedNodes[mergedNodes.length - 1]!;
    try {
      const pixelSourceId = this.allocatePixelSourceId();
      if (mergeRegion) {
        if (mergeRegion.width > this.renderer.maxTextureSize || mergeRegion.height > this.renderer.maxTextureSize) {
          throw new Error(`the result (${mergeRegion.width} × ${mergeRegion.height} px) is larger than the GPU limit of ${this.renderer.maxTextureSize}px`);
        }
        // Render only the merged layers, in their stack order, as their own document.
        const mergeDocument: ImageDocument = { ...document, layers: mergedNodes, activeLayerId: null };
        const mergedPixels = this.renderer.renderRegionToStraightRgba(mergeDocument, mergeRegion);
        this.renderer.uploadRgbaBytes(pixelSourceId, mergeRegion.width, mergeRegion.height, mergedPixels);
      } else {
        // Everything merged was hidden: the result is an empty 1×1 layer.
        this.renderer.createTransparentPixelSource(pixelSourceId, 1, 1);
      }
      const resultRegion = mergeRegion ?? { x: 0, y: 0, width: 1, height: 1 };
      const mergedLayer = createImageLayer({
        name: topNode.name,
        pixelSourceId,
        sourceWidth: resultRegion.width,
        sourceHeight: resultRegion.height,
        positionX: resultRegion.x,
        positionY: resultRegion.y,
      });
      this.store.applyChange((currentDocument) => replaceWithMergedLayer(currentDocument, mergedNodes, mergedLayer));
      this.statusBar.showMessage(`Merged ${mergedNodes.length} layers into "${topNode.name}".`);
    } catch (error) {
      this.statusBar.showMessage(`Merge failed: ${describeError(error)}`, "error");
    }
  }

  /**
   * @param document - Current document.
   * @param mergedNodes - Layers being merged.
   * @returns The whole-pixel bounds of everything visible among them, or null when nothing is visible.
   */
  private computeMergeRegion(document: ImageDocument, mergedNodes: readonly LayerNode[]): Rect | null {
    const visibleBounds: Rect[] = [];
    forEachLayerNode(mergedNodes, (node, ancestors) => {
      const isDrawn = [node, ...ancestors].every((layer) => layer.visible && layer.opacity > 0);
      const bounds = isDrawn && node.kind !== "group" ? computeLayerBounds(document, node) : null;
      if (bounds) {
        visibleBounds.push(bounds);
      }
    });
    if (visibleBounds.length === 0) {
      return null;
    }
    const left = Math.min(...visibleBounds.map((bounds) => bounds.x));
    const top = Math.min(...visibleBounds.map((bounds) => bounds.y));
    const right = Math.max(...visibleBounds.map((bounds) => bounds.x + bounds.width));
    const bottom = Math.max(...visibleBounds.map((bounds) => bounds.y + bounds.height));
    return roundRectOutward({ x: left, y: top, width: right - left, height: bottom - top });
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

  /**
   * Stores an edit of one layer's pixels as one undo step. The layer's
   * texture is changed in place and undo keeps only the changed rectangle
   * (compressed), so a small edit on a large layer costs little memory.
   * When another layer shares the same pixels, the edit gets its own copy
   * instead so the other layer is not changed.
   * @param layer - Layer that was edited.
   * @param originalImage - The layer's pixels before the edit.
   * @param editedPixels - The layer's pixels after the edit, same size.
   * @param documentChange - Optional document change that belongs to the same undo step.
   */
  private commitLayerPixelEdit(
    layer: ImageLayer,
    originalImage: RgbaImage,
    editedPixels: Uint8Array,
    documentChange?: (document: ImageDocument) => ImageDocument,
  ): void {
    const changedRect = findChangedRect(originalImage.pixels, editedPixels, originalImage.width, originalImage.height);
    if (!changedRect) {
      if (documentChange) {
        this.store.applyChange(documentChange);
      }
      return;
    }
    if (countLayersUsingPixelSource(this.store.getDocument(), layer.pixelSourceId) > 1) {
      const pixelSourceId = this.allocatePixelSourceId();
      this.renderer.uploadRgbaBytes(pixelSourceId, originalImage.width, originalImage.height, editedPixels);
      this.store.applyChange((currentDocument) => {
        const withOwnPixels = replaceLayerPixelSource(currentDocument, layer.id, pixelSourceId);
        return documentChange ? documentChange(withOwnPixels) : withOwnPixels;
      });
      return;
    }
    const patch = createPixelPatch(layer.pixelSourceId, changedRect, extractPixelRect(originalImage.pixels, originalImage.width, changedRect));
    this.renderer.writePixelRect(layer.pixelSourceId, changedRect, extractPixelRect(editedPixels, originalImage.width, changedRect));
    this.store.recordPixelEdit([patch], documentChange);
  }

  /** Frees textures that neither the document nor any undo/redo step uses. */
  private releaseUnreferencedPixels(): void {
    this.renderer.releaseUnreferencedSources(this.store.collectAllReferencedPixelSources());
  }

  /** @returns Memory held only for undo/redo: textures the current document no longer uses, plus pixel patches. */
  private measureHistoryMemoryBytes(): number {
    const currentSources = collectReferencedPixelSources(this.store.getDocument());
    return this.renderer.getPixelMemoryBytes(currentSources) + this.store.getPatchMemoryBytes() + this.store.getHistorySelectionBytes();
  }

  /** @returns A new, unused pixel source id. */
  private allocatePixelSourceId(): string {
    this.pixelSourceSequence += 1;
    return `source-${this.pixelSourceSequence}`;
  }

  /** Puts the active image layer back to its original size and orientation (not when locked). */
  private resetActiveLayerTransform(): void {
    const document = this.store.getDocument();
    const activeLayerId = document.activeLayerId;
    if (!activeLayerId) {
      return;
    }
    if (isLayerEffectivelyLocked(document, activeLayerId)) {
      this.statusBar.showMessage("The selected layer is locked.", "warning");
      return;
    }
    this.store.applyChange((currentDocument) => resetLayerTransform(currentDocument, activeLayerId));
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
    this.statusBar.update(
      this.store.getDocument(),
      this.viewport.getView(),
      this.renderer.getPixelMemoryBytes() + this.store.getPatchMemoryBytes(),
    );
  }

  /** Discards the current document after confirmation. */
  async startNewDocument(): Promise<void> {
    const layerCount = countDrawableLayers(this.store.getDocument());
    if (this.store.getDocument().layers.length > 0) {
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

  /**
   * Asks for a format (PNG, JPG or SVG) and saves the document in it.
   * Only one export runs at a time.
   */
  async exportDocument(): Promise<void> {
    const document = this.store.getDocument();
    if (document.layers.length === 0) {
      this.statusBar.showMessage("Nothing to export yet. Import an image first.", "warning");
      return;
    }
    if (this.isExporting) {
      return;
    }
    const choice = await this.exportDialog.open();
    if (!choice) {
      return;
    }
    this.isExporting = true;
    this.statusBar.showMessage(`Exporting ${choice.format.toUpperCase()}…`);
    try {
      // Export what the document looked like when the user chose to export.
      const exportFile = await this.buildExportFile(document, choice);
      const savedPath = await this.fileAccess.saveFile(exportFile.suggestedName, exportFile.fileType, exportFile.fileBytes);
      this.statusBar.showMessage(savedPath ? `Exported ${savedPath}` : "Export cancelled.");
    } catch (error) {
      this.statusBar.showMessage(`Export failed: ${describeError(error)}`, "error");
    } finally {
      this.isExporting = false;
    }
  }

  /**
   * Encodes the document in the chosen format.
   * @param document - Document to export.
   * @param choice - Format and its options.
   * @returns File bytes, file type and a suggested file name.
   */
  private async buildExportFile(
    document: ImageDocument,
    choice: ExportChoice,
  ): Promise<{ fileBytes: Uint8Array; fileType: SaveFileType; suggestedName: string }> {
    if (choice.format === "svg") {
      const svgText = await this.buildSvgExport(document);
      return { fileBytes: new TextEncoder().encode(svgText), fileType: SVG_FILE_TYPE, suggestedName: "composite.svg" };
    }
    const straightPixels = this.renderer.renderDocumentToStraightRgba(document);
    if (choice.format === "jpg") {
      const opaquePixels = flattenOntoBackground(straightPixels, choice.background);
      const jpegBytes = await encodeJpeg(document.widthPx, document.heightPx, opaquePixels, choice.quality);
      return { fileBytes: jpegBytes, fileType: JPEG_FILE_TYPE, suggestedName: "composite.jpg" };
    }
    const pngBytes = await encodePngRgba8(document.widthPx, document.heightPx, straightPixels);
    return { fileBytes: pngBytes, fileType: PNG_FILE_TYPE, suggestedName: "composite.png" };
  }

  /**
   * Builds an SVG with one Inkscape layer per visible layer, nested like the
   * layer groups. Moved/resized/rotated/skewed image layers keep their own
   * pixels plus a matrix; perspective-distorted layers are rendered to pixels
   * (within the canvas) because SVG has no perspective transform. Colour
   * layers become canvas-sized rectangles.
   * @param document - Document to export.
   * @returns SVG text.
   */
  private async buildSvgExport(document: ImageDocument): Promise<string> {
    return buildSvgDocument(document.widthPx, document.heightPx, await this.buildSvgNodes(document, document.layers));
  }

  /**
   * Converts visible layers (recursing into groups) to SVG entries, bottom to top.
   * @param document - Document the layers belong to.
   * @param nodes - Sibling layers, bottom to top.
   * @returns Entries for the layers that have something to show; empty groups are left out.
   */
  private async buildSvgNodes(document: ImageDocument, nodes: readonly LayerNode[]): Promise<SvgNodeEntry[]> {
    const entries: SvgNodeEntry[] = [];
    for (const node of nodes) {
      // The renderer skips these too, so the SVG matches the PNG export.
      if (!node.visible || node.opacity <= 0) {
        continue;
      }
      if (node.kind === "group") {
        const children = await this.buildSvgNodes(document, node.children);
        if (children.length > 0) {
          entries.push({ kind: "group", name: node.name, opacity: node.opacity, children });
        }
      } else if (node.kind === "color") {
        entries.push({ kind: "color", name: node.name, opacity: node.opacity, color: node.color });
      } else {
        const imageEntry = await this.buildSvgLayer(document, node);
        if (imageEntry) {
          entries.push(imageEntry);
        }
      }
    }
    return entries;
  }

  /**
   * Prepares one layer for SVG export.
   * @param document - Document the layer belongs to (for the canvas size).
   * @param layer - Visible layer.
   * @returns The entry, or null when the layer has nothing on the canvas to export.
   */
  private async buildSvgLayer(document: ImageDocument, layer: ImageLayer): Promise<SvgLayerEntry | null> {
    const cropRegion = computeFillRegion(layer);
    const affineTransform = computeAffineImageTransform(layer.cornerQuad, cropRegion.width, cropRegion.height);
    if (affineTransform) {
      const layerImage = this.renderer.readPixelSource(layer.pixelSourceId);
      if (!layerImage || cropRegion.width === 0 || cropRegion.height === 0) {
        return null;
      }
      const croppedPixels = copyPixelRegion(layerImage.pixels, layerImage.width, cropRegion);
      return {
        kind: "image",
        name: layer.name,
        opacity: layer.opacity,
        pngBytes: await encodePngRgba8(cropRegion.width, cropRegion.height, croppedPixels),
        pixelWidth: cropRegion.width,
        pixelHeight: cropRegion.height,
        transform: affineTransform,
      };
    }
    // Perspective: render just this layer, at full opacity, inside its bounds on the canvas.
    const bakeRegion = intersectWithCanvas(roundRectOutward(getQuadBounds(layer.cornerQuad)), document);
    if (!bakeRegion) {
      return null;
    }
    const singleLayerDocument = cropCanvasToRect(
      { ...document, layers: [{ ...layer, opacity: 1 }], activeLayerId: layer.id },
      bakeRegion,
    );
    const bakedPixels = this.renderer.renderDocumentToStraightRgba(singleLayerDocument);
    return {
      kind: "image",
      name: layer.name,
      opacity: layer.opacity,
      pngBytes: await encodePngRgba8(bakeRegion.width, bakeRegion.height, bakedPixels),
      pixelWidth: bakeRegion.width,
      pixelHeight: bakeRegion.height,
      transform: { a: 1, b: 0, c: 0, d: 1, e: bakeRegion.x, f: bakeRegion.y },
    };
  }

  /** Connects buttons in a bar (by data-action, data-tool, data-transform-mode) to commands. */
  private attachToolbarHandlers(toolbar: HTMLElement): void {
    const actions: Record<string, () => void> = {
      "new-document": () => void this.startNewDocument(),
      "import-images": () => void this.importViaDialog(),
      export: () => void this.exportDocument(),
      "zoom-to-fit": () => this.viewport.zoomToFit(),
      "zoom-actual": () => this.viewport.zoomToActualSize(),
      undo: () => this.store.undo(),
      redo: () => this.store.redo(),
      "reset-transform": () => this.resetActiveLayerTransform(),
      "open-canvas-size": () => void this.openCanvasSizeDialog(),
      "open-settings": () => this.openSettingsDialog(),
      "select-all": () => this.selectionController.selectAll(),
      deselect: () => this.selectionController.deselect(),
      "invert-selection": () => this.selectionController.invert(),
      "layer-via-copy": () => this.selectionCommands.copyToNewLayer(),
      "layer-via-cut": () => this.selectionCommands.cutToNewLayer(),
      "crop-canvas-to-selection": () => {
        if (this.selectionCommands.cropCanvasToSelection()) {
          this.viewport.zoomToFit();
        }
      },
      "crop-layer-to-selection": () => this.selectionCommands.cropLayerToSelection(),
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

  /**
   * Routes every colour swatch through the shared colour popover, so all of
   * them share one recent-colours list and the palettes. Throws if a swatch
   * is missing, like other required elements.
   * @param elements - DOM elements.
   */
  private attachColorPopover(elements: AppElements): void {
    const requireColorInput = (container: HTMLElement, selector: string): HTMLInputElement => {
      const input = container.querySelector<HTMLInputElement>(selector);
      if (!input) {
        throw new Error(`Missing colour input ${selector}`);
      }
      return input;
    };
    // Paint Bucket colour, shared with Paint Brush and Draw (also the starting colour of new colour layers).
    this.colorPopover.bindSwatchInput(requireColorInput(elements.optionsBar, "#fill-color"));
    this.colorPopover.bindSwatchInput(requireColorInput(elements.exportDialog, '[data-role="jpeg-background"]'));
    // Colour that Shaped Select and Brush Select match when "Swatch colour" is chosen.
    this.colorPopover.bindSwatchInput(requireColorInput(elements.optionsBar, "#select-limit-color"));
    // The colour layer input is hidden; the layer panel opens the popover for it.
    this.colorPopover.trackInput(elements.layerPanel.colorInput);
  }

  /** Global shortcuts: Ctrl+N/O/E, Ctrl+0/1, Ctrl+Plus / Ctrl+Minus (zoom in / out), Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y, Delete, Ctrl+G / Ctrl+Shift+G (group / ungroup), M or V (move), H (pan), T or Ctrl+T (transform), C (crop), G (paint bucket), W (matching colour selection), S (shaped select), Q (brush select), Shift+Q (quick select), B (paint brush), N (draw), E (eraser), Ctrl+A / Ctrl+D / Ctrl+Shift+I (select all / deselect / invert), Ctrl+J / Ctrl+Shift+J (layer via copy / cut). Delete clears the selected pixels when something is selected. The wheel-mode hotkey from Settings is checked first. */
  private attachKeyboardShortcuts(): void {
    window.addEventListener("keydown", (event) => {
      if (isKeyboardOwnedByControl(event.target)) {
        return;
      }
      // The user's own hotkey wins over the built-in shortcuts (the Settings field refuses exact clashes).
      if (matchesHotkey(event, this.settings.get().wheelModeToggleKey)) {
        event.preventDefault();
        // Holding the key must not flip the mode back and forth with auto-repeat.
        if (event.repeat) {
          return;
        }
        this.toggleWheelMode();
        return;
      }
      const shortcutKey = `${event.ctrlKey || event.metaKey ? "Ctrl+" : ""}${event.key.toLowerCase()}`;
      const shortcut = this.shortcutActions[shortcutKey];
      if (shortcut) {
        event.preventDefault();
        shortcut(event);
      }
    });
  }

  /**
   * Builds the global shortcut table once. Actions that care about Shift read it from the event.
   * @returns Actions keyed "Ctrl+key" or "key", with the key lower-case.
   */
  private createShortcutActions(): Record<string, (event: KeyboardEvent) => void> {
    return {
      "Ctrl+n": () => void this.startNewDocument(),
      "Ctrl+o": () => void this.importViaDialog(),
      "Ctrl+e": () => void this.exportDocument(),
      "Ctrl+0": () => this.viewport.zoomToFit(),
      "Ctrl+1": () => this.viewport.zoomToActualSize(),
      // "=" is the unshifted Plus key on the main row; "+" covers Shift+= and the numpad.
      "Ctrl+=": () => this.viewport.zoomByStep("in"),
      "Ctrl++": () => this.viewport.zoomByStep("in"),
      // "-" covers the main row and the numpad.
      "Ctrl+-": () => this.viewport.zoomByStep("out"),
      "Ctrl+z": (event) => (event.shiftKey ? this.store.redo() : this.store.undo()),
      "Ctrl+y": () => this.store.redo(),
      // With a selection, Delete clears the selected pixels; without one it deletes the layer.
      delete: () => (this.selectionCommands.hasSelection() ? this.selectionCommands.clearSelectedPixels() : this.layerPanel.deleteActiveLayer()),
      "Ctrl+j": (event) => (event.shiftKey ? this.selectionCommands.cutToNewLayer() : this.selectionCommands.copyToNewLayer()),
      "Ctrl+g": (event) => (event.shiftKey ? this.layerPanel.ungroupActiveLayer() : this.layerPanel.groupSelectedLayers()),
      v: () => this.toolState.setTool("move"),
      t: () => this.toolState.setTool("text"),
      c: () => this.toolState.setTool("crop"),
      g: () => this.toolState.setTool("fill"),
      m: () => this.toolState.setTool("move"),
      h: () => this.toolState.setTool("pan"),
      "Ctrl+t": () => this.toolState.setTool("transform"),
      w: () => this.toolState.setTool("color-select"),
      s: () => this.toolState.setTool("shape-select"),
      q: (event) => this.toolState.setTool(event.shiftKey ? "quick-select" : "brush-select"),
      b: () => this.toolState.setTool("paint-brush"),
      n: () => this.toolState.setTool("draw"),
      e: () => this.toolState.setTool("eraser"),
      "Ctrl+a": () => this.selectionController.selectAll(),
      "Ctrl+d": () => this.selectionController.deselect(),
      "Ctrl+i": (event) => event.shiftKey && this.selectionController.invert(),
    };
  }

  /** Switches what the plain wheel / two-finger swipe does (status bar click or hotkey). */
  private toggleWheelMode(): void {
    const nextMode = this.settings.get().wheelMode === "pan" ? "zoom" : "pan";
    this.settings.update({ wheelMode: nextMode });
    this.statusBar.showMessage(nextMode === "pan" ? "Mouse wheel now pans." : "Mouse wheel now zooms.");
  }

  /** Pushes the wheel and zoom settings to the viewport and the status bar indicator. */
  private applyNavigationSettings(values: SettingsValues): void {
    this.viewport.setWheelBehaviour({ mode: values.wheelMode, zoomSensitivity: values.zoomSensitivity });
    this.statusBar.showWheelMode(values.wheelMode, describeStoredHotkey(values.wheelModeToggleKey));
  }
}

/**
 * @param rect - Rectangle with fractional edges.
 * @returns The smallest whole-pixel rectangle containing it.
 */
function roundRectOutward(rect: Rect): Rect {
  const left = Math.floor(rect.x);
  const top = Math.floor(rect.y);
  return { x: left, y: top, width: Math.ceil(rect.x + rect.width) - left, height: Math.ceil(rect.y + rect.height) - top };
}

/**
 * @param rect - Whole-pixel rectangle in document pixels.
 * @param document - Document whose canvas bounds to use.
 * @returns The part of the rectangle on the canvas, or null if none.
 */
function intersectWithCanvas(rect: Rect, document: ImageDocument): Rect | null {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(document.widthPx, rect.x + rect.width);
  const bottom = Math.min(document.heightPx, rect.y + rect.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/**
 * @param softMask - One byte per pixel, 0..255.
 * @returns A mask with 255 wherever the input is above 0.
 */
function createHardMask(softMask: Uint8Array): Uint8Array {
  return softMask.map((maskValue) => (maskValue > 0 ? 255 : 0));
}

/**
 * @param error - Anything thrown.
 * @returns A readable message.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
