/**
 * Owns the canvas viewport: sizing, zoom and pan, pointer interaction, the
 * selection outline overlay and file drops. Rendering is scheduled on demand
 * (one frame per change) instead of a continuous loop, so an idle editor uses
 * no CPU or GPU time.
 */
import type { Point, Quad } from "../document/geometry";
import type { ImageDocument, ImageLayer, LayerNode } from "../document/document-model";
import { applyLayerCrop, computeFullSourceQuad, cropLayerFromHandle } from "../document/crop-operations";
import { getHandlePosition, listTransformHandles, type TransformHandle } from "../document/transform-math";
import type { DocumentStore } from "../document/document-store";
import { findLayerById } from "../document/document-model";
import {
  findSelectableLayerAtPoint,
  findTopmostLayerAtPoint,
  getLayerTransformQuad,
  isLayerEffectivelyLocked,
  isLayerEffectivelyVisible,
  setActiveLayer,
  transformLayerFromStart,
  translateLayer,
} from "../document/layer-operations";
import type { LayerCropPreview, WebGLRenderer } from "../render/webgl-renderer";
import {
  computeCenteredView,
  computeFitView,
  documentToScreen,
  screenToDocument,
  zoomAroundPoint,
  type ViewTransform,
} from "../render/view-transform";
import type { SelectionModifiers } from "./selection-controller";
import type { CanvasToolInteraction } from "./selection-interaction";
import type { ToolState } from "./tool-state";
import type { WheelMode } from "./app-settings";
import { ASSET_DRAG_MIME_TYPE } from "./asset-panel";
import {
  chooseCursorForTarget,
  classifyTransformPress,
  computeTransformedQuad,
  findHandleAtScreenPoint,
  type TransformAction,
  type TransformModifiers,
} from "./transform-interaction";

/** Milliseconds per marching-ants step. */
const MARCHING_ANTS_STEP_MS = 150;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Zoom multiplier per standard mouse-wheel notch. */
const WHEEL_ZOOM_STEP = 1.15;
/** Wheel delta, in pixels, that one standard mouse notch reports (Chromium/WebView2 on Windows). */
const PIXELS_PER_WHEEL_NOTCH = 100;
/** Line height used to convert line-mode wheel deltas to pixels. */
const PIXELS_PER_WHEEL_LINE = 16;
/** Largest zoom change one wheel event may cause, so a fast flick can't jump wildly. */
const MAX_ZOOM_FACTOR_PER_WHEEL_EVENT = 2;
/** Half the side length of a drawn transform handle, in screen pixels. */
const HANDLE_DRAW_HALF_SIZE_PX = 4;

/** Elements the controller manages. */
export interface ViewportElements {
  readonly container: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly overlay: SVGSVGElement;
  readonly dropHint: HTMLElement;
}

/** What wheel input does (from the settings). */
export interface WheelBehaviour {
  /** Plain wheel / two-finger swipe: "pan" moves the view, "zoom" zooms it. */
  readonly mode: WheelMode;
  /** Multiplier on zoom speed for pinch and wheel zoom. */
  readonly zoomSensitivity: number;
}

/** In-progress pointer gesture. */
type PointerGesture =
  | { readonly kind: "pan"; readonly pointerId: number; readonly startScreen: Point; readonly startView: ViewTransform }
  /** A drag owned by a tool interaction (Shaped Select, Brush Select). */
  | { readonly kind: "tool-interaction"; readonly pointerId: number; readonly interaction: CanvasToolInteraction }
  | {
      readonly kind: "move-layer";
      readonly pointerId: number;
      readonly layerId: string;
      /** Merges every step of this drag into one undo step. */
      readonly coalesceKey: string;
      readonly startDocument: Point;
      appliedDeltaX: number;
      appliedDeltaY: number;
    }
  | {
      readonly kind: "layer-crop";
      readonly pointerId: number;
      readonly layerId: string;
      /** Merges every step of this drag into one undo step. */
      readonly coalesceKey: string;
      readonly startLayer: ImageLayer;
      readonly handle: TransformHandle;
    }
  | {
      readonly kind: "transform";
      readonly pointerId: number;
      readonly layerId: string;
      /** Merges every step of this drag into one undo step. */
      readonly coalesceKey: string;
      readonly action: Exclude<TransformAction, "move">;
      readonly handle: TransformHandle | null;
      /** The layer or group as it was when the drag began; every step maps from it. */
      readonly startNode: LayerNode;
      readonly startQuad: Quad;
      /** Box the user is dragging. For a group it differs from the members' bounds once rotated. */
      currentQuad: Quad;
      readonly dragStart: Point;
    };

export class ViewportController {
  private view: ViewTransform = { zoom: 1, offsetX: 0, offsetY: 0 };
  private renderPending = false;
  private activeGesture: PointerGesture | null = null;
  private isSpaceHeld = false;
  private wheelBehaviour: WheelBehaviour = { mode: "pan", zoomSensitivity: 1 };
  /** Last pointer position over the viewport, so the cursor can update on key changes. */
  private lastHoverScreenPoint: Point | null = null;
  /** Increments per drag so each drag is exactly one undo step. */
  private gestureSequence = 0;
  private readonly viewListeners = new Set<() => void>();
  /** Handles assets dragged in from the Assets panel. */
  private assetDropHandler: ((assetIndex: number, documentPoint: Point) => void) | null = null;
  /** Handles Paint Bucket clicks. */
  private fillHandler: ((documentPoint: Point) => void) | null = null;
  /** Tools that run their own gestures (selection shapes and brush). */
  private readonly toolInteractions: CanvasToolInteraction[] = [];
  /** Redraw timer for the marching ants, running only while something is selected. */
  private marchingAntsTimer: number | null = null;
  private colorSelectHandler: ((documentPoint: Point, modifiers: SelectionModifiers) => void) | null = null;
  /** Explains to the user why a press did nothing (locked layer, colour layer…). */
  private blockedActionHandler: ((message: string) => void) | null = null;
  /** Cuts the selection to its own layer before Move or Transform acts on it; returns that layer. */
  private selectionLiftHandler: (() => LayerNode | null) | null = null;

  /**
   * @param elements - DOM elements of the viewport.
   * @param store - Document store to read and edit.
   * @param renderer - Renderer bound to the canvas.
   * @param toolState - Active tool, which decides what a press does.
   * @param onFilesDropped - Called with image files dropped onto the viewport.
   */
  constructor(
    private readonly elements: ViewportElements,
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly toolState: ToolState,
    private readonly onFilesDropped: (files: File[]) => void,
  ) {
    new ResizeObserver(() => this.handleResize()).observe(elements.container);
    this.attachPointerHandlers();
    this.attachWheelHandler();
    this.attachKeyboardPanHandlers();
    this.attachDropHandlers();
    toolState.subscribe(() => {
      this.requestRender();
      this.refreshHoverCursor();
    });
    this.handleResize();
  }

  /** @returns The current view transform. */
  getView(): ViewTransform {
    return this.view;
  }

  /**
   * Registers a callback fired when zoom or pan changes.
   * @param listener - Callback.
   */
  onViewChanged(listener: () => void): void {
    this.viewListeners.add(listener);
  }

  /** Fits the whole document in the viewport. */
  zoomToFit(): void {
    const document = this.store.getDocument();
    const { width, height } = this.getViewportSize();
    this.setView(computeFitView(document.widthPx, document.heightPx, width, height));
  }

  /** Shows the document at 100%, centred. */
  zoomToActualSize(): void {
    const document = this.store.getDocument();
    const { width, height } = this.getViewportSize();
    this.setView(computeCenteredView(document.widthPx, document.heightPx, width, height, 1));
  }

  /**
   * Zooms one step in or out around the centre of the viewport, using the
   * same step size as one mouse-wheel notch (keyboard Ctrl+Plus / Ctrl+Minus).
   * @param direction - "in" to magnify, "out" to shrink.
   */
  zoomByStep(direction: "in" | "out"): void {
    const { width, height } = this.getViewportSize();
    const zoomFactor = direction === "in" ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
    const viewportCentre: Point = { x: width / 2, y: height / 2 };
    this.setView(zoomAroundPoint(this.view, zoomFactor, viewportCentre));
  }

  /**
   * Keeps redrawing a few times a second while something is selected, so the
   * marching ants move; stops when nothing is selected.
   * @param hasSelection - Whether the document has a selection.
   */
  private syncMarchingAntsTimer(hasSelection: boolean): void {
    if (hasSelection && this.marchingAntsTimer === null) {
      this.marchingAntsTimer = window.setInterval(() => this.requestRender(), MARCHING_ANTS_STEP_MS);
    } else if (!hasSelection && this.marchingAntsTimer !== null) {
      window.clearInterval(this.marchingAntsTimer);
      this.marchingAntsTimer = null;
    }
  }

  /** Schedules a redraw on the next animation frame (coalesces repeated calls). */
  requestRender(): void {
    if (this.renderPending) {
      return;
    }
    this.renderPending = true;
    requestAnimationFrame(() => {
      this.renderPending = false;
      this.renderNow();
    });
  }

  /** Draws the canvas and updates the overlay immediately. */
  private renderNow(): void {
    const document = this.store.getDocument();
    const dashPhase = Math.floor(performance.now() / MARCHING_ANTS_STEP_MS);
    this.renderer.renderViewport(document, this.view, window.devicePixelRatio || 1, this.computeCropPreview(), dashPhase);
    this.syncMarchingAntsTimer(document.selection !== null);
    this.updateSelectionOutline();
    this.elements.dropHint.hidden = document.layers.length > 0;
  }

  /**
   * With the Crop tool, the active layer's cropped-away pixels are drawn as a
   * faint ghost so the user sees what the crop handles hide.
   * @returns The ghost to draw, or null when there is nothing to preview.
   */
  private computeCropPreview(): LayerCropPreview | null {
    if (this.toolState.getTool() !== "crop") {
      return null;
    }
    const activeLayer = this.findActiveImageLayer();
    if (!activeLayer) {
      return null;
    }
    const fullSourceQuad = computeFullSourceQuad(activeLayer);
    return fullSourceQuad ? { layerId: activeLayer.id, fullSourceQuad } : null;
  }

  /**
   * Redraws the SVG overlay: the active layer's outline, with handles for the
   * Transform and Crop tools. With Crop, the full (uncropped) extent of the
   * layer is also outlined with a dashed line.
   */
  private updateSelectionOutline(): void {
    const overlay = this.elements.overlay;
    overlay.replaceChildren();
    this.findToolInteraction()?.drawOverlay(overlay, (documentPoint) => documentToScreen(this.view, documentPoint), this.view.zoom);
    const activeNode = this.findActiveVisibleNode();
    const document = this.store.getDocument();
    const gesture = this.activeGesture;
    // While a group is transformed its box is the dragged quad, not the members' bounds.
    const outlineQuad =
      gesture?.kind === "transform" && activeNode?.id === gesture.layerId
        ? gesture.currentQuad
        : activeNode
          ? getLayerTransformQuad(document, activeNode)
          : null;
    if (!activeNode || !outlineQuad) {
      return;
    }
    const cropPreview = this.computeCropPreview();
    if (cropPreview) {
      this.drawQuadOutline(cropPreview.fullSourceQuad, "crop-extent-outline");
    }
    this.drawQuadOutline(outlineQuad, "layer-outline");
    const tool = this.toolState.getTool();
    const showsTransformHandles = tool === "transform" && this.describeTransformBlock(document, activeNode) === null;
    const showsCropHandles = tool === "crop" && activeNode.kind === "image" && !isLayerEffectivelyLocked(document, activeNode.id);
    if (showsTransformHandles || showsCropHandles) {
      this.drawTransformHandles(outlineQuad);
    }
  }

  /**
   * @returns The active layer or group when it and every group around it are visible.
   */
  private findActiveVisibleNode(): LayerNode | undefined {
    const document = this.store.getDocument();
    const activeNode = findLayerById(document, document.activeLayerId);
    return activeNode && isLayerEffectivelyVisible(document, activeNode.id) ? activeNode : undefined;
  }

  /** @returns The active layer when it is a visible image layer (the only kind crop and fill act on). */
  private findActiveImageLayer(): ImageLayer | undefined {
    const activeNode = this.findActiveVisibleNode();
    return activeNode?.kind === "image" ? activeNode : undefined;
  }

  /**
   * Explains why a layer or group cannot be moved or transformed.
   * @param document - Current document.
   * @param node - Layer or group to check.
   * @returns A message for the user, or null when it can be moved.
   */
  private describeTransformBlock(document: ImageDocument, node: LayerNode): string | null {
    if (isLayerEffectivelyLocked(document, node.id)) {
      return `"${node.name}" is locked.`;
    }
    if (node.kind === "color") {
      return "Colour layers always fill the canvas, so they cannot be moved or transformed.";
    }
    if (!getLayerTransformQuad(document, node)) {
      return `"${node.name}" has nothing to move.`;
    }
    return null;
  }

  /** Passes a "why nothing happened" message to the app. */
  private reportBlockedAction(message: string): void {
    this.blockedActionHandler?.(message);
  }

  /**
   * Outlines a quad on the overlay.
   * @param quad - Corners in document pixels.
   * @param className - CSS class that styles the line.
   */
  private drawQuadOutline(quad: Quad, className: string): void {
    const outline = window.document.createElementNS(SVG_NAMESPACE, "polygon");
    const screenCorners = quad.map((corner) => documentToScreen(this.view, corner));
    outline.setAttribute("points", screenCorners.map((corner) => `${corner.x + 0.5},${corner.y + 0.5}`).join(" "));
    outline.setAttribute("class", className);
    this.elements.overlay.appendChild(outline);
  }

  /** Draws the eight square handles of the transform box. */
  private drawTransformHandles(quad: Quad): void {
    for (const handle of listTransformHandles()) {
      const handleScreen = documentToScreen(this.view, getHandlePosition(quad, handle));
      const handleSquare = window.document.createElementNS(SVG_NAMESPACE, "rect");
      handleSquare.setAttribute("x", String(Math.round(handleScreen.x) - HANDLE_DRAW_HALF_SIZE_PX + 0.5));
      handleSquare.setAttribute("y", String(Math.round(handleScreen.y) - HANDLE_DRAW_HALF_SIZE_PX + 0.5));
      handleSquare.setAttribute("width", String(HANDLE_DRAW_HALF_SIZE_PX * 2));
      handleSquare.setAttribute("height", String(HANDLE_DRAW_HALF_SIZE_PX * 2));
      handleSquare.setAttribute("class", "transform-handle");
      this.elements.overlay.appendChild(handleSquare);
    }
  }

  /** Matches the canvas backing store to its displayed size in device pixels. */
  private handleResize(): void {
    const { width, height } = this.getViewportSize();
    const devicePixelRatio = window.devicePixelRatio || 1;
    this.elements.canvas.width = Math.max(1, Math.round(width * devicePixelRatio));
    this.elements.canvas.height = Math.max(1, Math.round(height * devicePixelRatio));
    this.requestRender();
    // The view is unchanged, but what it shows did change (scroll bars depend on it).
    this.notifyViewListeners();
  }

  /** @returns Viewport size in CSS pixels. */
  getViewportSize(): { width: number; height: number } {
    const bounds = this.elements.container.getBoundingClientRect();
    return { width: bounds.width, height: bounds.height };
  }

  /**
   * Pans to a new offset, keeping the zoom (used by the scroll bars).
   * @param offsetX - Screen x of the document origin, in CSS pixels.
   * @param offsetY - Screen y of the document origin, in CSS pixels.
   */
  setViewOffset(offsetX: number, offsetY: number): void {
    this.setView({ ...this.view, offsetX, offsetY });
  }

  /**
   * Sets what wheel input does; called whenever the settings change.
   * @param behaviour - Wheel mode and zoom sensitivity.
   */
  setWheelBehaviour(behaviour: WheelBehaviour): void {
    this.wheelBehaviour = behaviour;
  }

  /** Replaces the view, redraws and notifies listeners. */
  private setView(nextView: ViewTransform): void {
    this.view = nextView;
    this.requestRender();
    this.notifyViewListeners();
  }

  private notifyViewListeners(): void {
    for (const listener of this.viewListeners) {
      listener();
    }
  }

  /** @returns Pointer position relative to the viewport, in CSS pixels. */
  private getScreenPoint(event: MouseEvent): Point {
    const bounds = this.elements.container.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  /**
   * Pointer handling: middle button, Space+left, or left with the Pan tool
   * pans; otherwise the left button selects the topmost layer under the
   * cursor and drags it.
   */
  private attachPointerHandlers(): void {
    const container = this.elements.container;
    container.addEventListener("pointerdown", (event) => this.handlePointerDown(event));
    container.addEventListener("pointermove", (event) => this.handlePointerMove(event));
    const finishGesture = (event: PointerEvent): void => {
      const finishedGesture = this.activeGesture;
      if (finishedGesture?.pointerId === event.pointerId) {
        this.activeGesture = null;
        container.releasePointerCapture(event.pointerId);
        if (finishedGesture.kind === "tool-interaction") {
          this.finishToolInteraction(finishedGesture.interaction, event);
        }
        if (finishedGesture.kind === "pan") {
          // Drop the "grabbing" hand back to whatever the tool shows on hover.
          this.updateHoverCursor(this.getScreenPoint(event));
        }
      }
    };
    container.addEventListener("pointerup", finishGesture);
    container.addEventListener("pointercancel", finishGesture);
  }

  /**
   * A press pans the view instead of reaching the active tool when it is the
   * middle button, or the left button with Space held or the Pan tool active.
   * @param event - The pointerdown event.
   * @returns True when the press should start a pan.
   */
  private isPanPress(event: PointerEvent): boolean {
    if (event.button === 1) {
      return true;
    }
    return event.button === 0 && (this.isSpaceHeld || this.toolState.getTool() === "pan");
  }

  /** Starts a pan, a transform, or a layer move, depending on the tool and target. */
  private handlePointerDown(event: PointerEvent): void {
    if (this.activeGesture) {
      return;
    }
    const screenPoint = this.getScreenPoint(event);
    if (this.isPanPress(event)) {
      event.preventDefault();
      this.activeGesture = { kind: "pan", pointerId: event.pointerId, startScreen: screenPoint, startView: this.view };
      this.elements.container.setPointerCapture(event.pointerId);
      this.elements.container.style.cursor = "grabbing";
      return;
    }
    if (event.button !== 0) {
      return;
    }
    const documentPoint = screenToDocument(this.view, screenPoint);
    const toolInteraction = this.findToolInteraction();
    if (toolInteraction) {
      if (toolInteraction.pointerDown(documentPoint, event)) {
        this.activeGesture = { kind: "tool-interaction", pointerId: event.pointerId, interaction: toolInteraction };
        this.elements.container.setPointerCapture(event.pointerId);
      }
      this.requestRender();
      return;
    }
    const tool = this.toolState.getTool();
    if ((tool === "move" || tool === "transform") && this.store.getDocument().selection) {
      this.liftSelectionAndStartGesture(event, screenPoint, documentPoint);
      return;
    }
    if (tool === "transform" && this.tryStartTransformGesture(event, screenPoint, documentPoint)) {
      return;
    }
    if (this.toolState.getTool() === "crop") {
      this.handleCropPointerDown(event, screenPoint, documentPoint);
      return;
    }
    if (this.toolState.getTool() === "fill") {
      // The fill only ever changes the active layer, so a click never changes the selection.
      this.fillHandler?.(documentPoint);
      return;
    }
    if (this.toolState.getTool() === "color-select") {
      // Samples the active layer only, so a click never changes which layer is active.
      this.colorSelectHandler?.(documentPoint, { isShiftHeld: event.shiftKey, isAltHeld: event.altKey });
      return;
    }
    const selectedNode = this.selectNodeAtPoint(documentPoint);
    if (selectedNode) {
      this.tryStartMoveGesture(event.pointerId, selectedNode, documentPoint);
    }
  }

  /**
   * Move or Transform press while something is selected: the selected pixels
   * of the active layer are cut to their own layer first (one undo step),
   * then the press drags that layer. With Transform the press is checked
   * against the new layer's handles, so pressing inside it moves it.
   */
  private liftSelectionAndStartGesture(event: PointerEvent, screenPoint: Point, documentPoint: Point): void {
    const liftedLayer = this.selectionLiftHandler?.();
    if (!liftedLayer) {
      return;
    }
    if (this.toolState.getTool() === "transform") {
      this.tryStartTransformGesture(event, screenPoint, documentPoint);
      return;
    }
    this.tryStartMoveGesture(event.pointerId, liftedLayer, documentPoint);
  }

  /**
   * Selects what a canvas click hits (see findSelectableLayerAtPoint).
   * @param documentPoint - Click position in document pixels.
   * @returns The selected layer or group, or undefined for empty canvas.
   */
  private selectNodeAtPoint(documentPoint: Point): LayerNode | undefined {
    const selectedNode = findSelectableLayerAtPoint(this.store.getDocument(), documentPoint);
    // Selecting is not an undo step of its own.
    this.store.applyChange((document) => setActiveLayer(document, selectedNode ? selectedNode.id : null), { recordHistory: false });
    return selectedNode;
  }

  /**
   * With the Transform tool, a press on the active layer's box starts a
   * transform (handles, rotate zone) or a move (inside), even when another
   * layer is drawn on top of it.
   * @returns True when a gesture was started.
   */
  private tryStartTransformGesture(event: PointerEvent, screenPoint: Point, documentPoint: Point): boolean {
    const document = this.store.getDocument();
    const activeNode = this.findActiveVisibleNode();
    const startQuad = activeNode ? getLayerTransformQuad(document, activeNode) : null;
    if (!activeNode || !startQuad) {
      return false;
    }
    const target = classifyTransformPress(
      startQuad,
      this.view,
      screenPoint,
      documentPoint,
      this.toolState.getTransformMode(),
      readModifiers(event),
    );
    if (!target) {
      return false;
    }
    const blockReason = this.describeTransformBlock(document, activeNode);
    if (blockReason) {
      this.reportBlockedAction(blockReason);
      return true;
    }
    if (target.action === "move") {
      this.tryStartMoveGesture(event.pointerId, activeNode, documentPoint);
      return true;
    }
    this.gestureSequence += 1;
    this.activeGesture = {
      kind: "transform",
      pointerId: event.pointerId,
      layerId: activeNode.id,
      coalesceKey: `transform-${this.gestureSequence}`,
      action: target.action,
      handle: target.handle,
      startNode: activeNode,
      startQuad,
      currentQuad: startQuad,
      dragStart: documentPoint,
    };
    this.elements.container.setPointerCapture(event.pointerId);
    return true;
  }

  /**
   * Crop tool press: a handle of the active layer crops it; elsewhere selects
   * a layer. (The canvas is cropped from the Canvas Size dialog instead.)
   */
  private handleCropPointerDown(event: PointerEvent, screenPoint: Point, documentPoint: Point): void {
    const document = this.store.getDocument();
    const activeLayer = this.findActiveImageLayer();
    const grabbedHandle = activeLayer ? findHandleAtScreenPoint(activeLayer.cornerQuad, this.view, screenPoint) : null;
    if (activeLayer && grabbedHandle) {
      if (isLayerEffectivelyLocked(document, activeLayer.id)) {
        this.reportBlockedAction(`"${activeLayer.name}" is locked.`);
        return;
      }
      this.gestureSequence += 1;
      this.activeGesture = {
        kind: "layer-crop",
        pointerId: event.pointerId,
        layerId: activeLayer.id,
        coalesceKey: `layer-crop-${this.gestureSequence}`,
        startLayer: activeLayer,
        handle: grabbedHandle,
      };
      this.elements.container.setPointerCapture(event.pointerId);
      return;
    }
    // Crop acts on single image layers, so select the layer itself, not its group.
    const hitLayer = findTopmostLayerAtPoint(document, documentPoint);
    this.store.applyChange((currentDocument) => setActiveLayer(currentDocument, hitLayer ? hitLayer.id : null), {
      recordHistory: false,
    });
  }

  /** Continues a layer crop drag; every step merges into one undo step. */
  private continueLayerCropGesture(gesture: Extract<PointerGesture, { kind: "layer-crop" }>, pointer: Point): void {
    const cropResult = cropLayerFromHandle(gesture.startLayer, gesture.handle, pointer);
    if (cropResult) {
      this.store.applyChange((document) => applyLayerCrop(document, gesture.layerId, cropResult), {
        coalesceKey: gesture.coalesceKey,
      });
    }
  }

  /**
   * Begins dragging a layer or group by whole pixels, unless it is locked or a colour layer.
   * @param pointerId - Pointer that pressed.
   * @param node - Layer or group to drag.
   * @param documentPoint - Press position in document pixels.
   */
  private tryStartMoveGesture(pointerId: number, node: LayerNode, documentPoint: Point): void {
    const blockReason = this.describeTransformBlock(this.store.getDocument(), node);
    if (blockReason) {
      this.reportBlockedAction(blockReason);
      return;
    }
    this.gestureSequence += 1;
    this.activeGesture = {
      kind: "move-layer",
      pointerId,
      layerId: node.id,
      coalesceKey: `move-${this.gestureSequence}`,
      startDocument: documentPoint,
      appliedDeltaX: 0,
      appliedDeltaY: 0,
    };
    this.elements.container.setPointerCapture(pointerId);
  }

  /** Continues the active gesture. */
  private handlePointerMove(event: PointerEvent): void {
    const gesture = this.activeGesture;
    const screenPoint = this.getScreenPoint(event);
    if (!gesture) {
      this.lastHoverScreenPoint = screenPoint;
      this.updateHoverCursor(screenPoint);
      const hoverInteraction = this.findToolInteraction();
      if (hoverInteraction) {
        hoverInteraction.pointerMove(screenToDocument(this.view, screenPoint), event);
        this.requestRender();
      }
      return;
    }
    if (gesture.pointerId !== event.pointerId) {
      return;
    }
    if (gesture.kind === "tool-interaction") {
      gesture.interaction.pointerMove(screenToDocument(this.view, screenPoint), event);
      this.requestRender();
      return;
    }
    if (gesture.kind === "layer-crop") {
      this.continueLayerCropGesture(gesture, screenToDocument(this.view, screenPoint));
      return;
    }
    if (gesture.kind === "transform") {
      const transformedQuad = computeTransformedQuad(
        gesture.action,
        gesture.handle,
        gesture.startQuad,
        gesture.dragStart,
        screenToDocument(this.view, screenPoint),
        readModifiers(event),
      );
      gesture.currentQuad = transformedQuad;
      this.store.applyChange((document) => transformLayerFromStart(document, gesture.startNode, gesture.startQuad, transformedQuad), {
        coalesceKey: gesture.coalesceKey,
      });
      return;
    }
    if (gesture.kind === "pan") {
      this.setView({
        ...gesture.startView,
        offsetX: gesture.startView.offsetX + screenPoint.x - gesture.startScreen.x,
        offsetY: gesture.startView.offsetY + screenPoint.y - gesture.startScreen.y,
      });
      return;
    }
    // Layer moves snap to whole document pixels so untransformed layers stay
    // pixel-aligned and export without resampling blur.
    const documentPoint = screenToDocument(this.view, screenPoint);
    const totalDeltaX = Math.round(documentPoint.x - gesture.startDocument.x);
    const totalDeltaY = Math.round(documentPoint.y - gesture.startDocument.y);
    const stepX = totalDeltaX - gesture.appliedDeltaX;
    const stepY = totalDeltaY - gesture.appliedDeltaY;
    if (stepX === 0 && stepY === 0) {
      return;
    }
    gesture.appliedDeltaX = totalDeltaX;
    gesture.appliedDeltaY = totalDeltaY;
    this.store.applyChange((document) => translateLayer(document, gesture.layerId, stepX, stepY), {
      coalesceKey: gesture.coalesceKey,
    });
  }

  /** Shows what a press would do under the cursor for the Transform and Crop tools. */
  private updateHoverCursor(screenPoint: Point): void {
    const container = this.elements.container;
    const document = this.store.getDocument();
    if (this.activeGesture?.kind === "pan") {
      container.style.cursor = "grabbing";
      return;
    }
    if (this.isSpaceHeld || this.toolState.getTool() === "pan") {
      container.style.cursor = "grab";
      return;
    }
    if (this.toolState.getTool() === "text") {
      container.style.cursor = "text";
      return;
    }
    const activeNode = this.findActiveVisibleNode();
    if (["crop", "fill", "color-select", "shape-select", "brush-select", "quick-select", "paint-brush", "draw", "eraser"].includes(this.toolState.getTool())) {
      container.style.cursor = "crosshair";
      return;
    }
    const transformQuad = activeNode && this.describeTransformBlock(document, activeNode) === null ? getLayerTransformQuad(document, activeNode) : null;
    if (this.toolState.getTool() !== "transform" || !transformQuad) {
      container.style.cursor = "default";
      return;
    }
    const target = classifyTransformPress(
      transformQuad,
      this.view,
      screenPoint,
      screenToDocument(this.view, screenPoint),
      this.toolState.getTransformMode(),
      { shiftKey: false, altKey: false, ctrlKey: false },
    );
    container.style.cursor = chooseCursorForTarget(target);
  }

  /**
   * Converts a wheel event's deltas to CSS pixels whatever its deltaMode.
   * @param event - The wheel event.
   * @returns Horizontal and vertical scroll distance in pixels.
   */
  private readWheelDeltaInPixels(event: WheelEvent): { deltaX: number; deltaY: number } {
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      return { deltaX: event.deltaX * PIXELS_PER_WHEEL_LINE, deltaY: event.deltaY * PIXELS_PER_WHEEL_LINE };
    }
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      const { width, height } = this.getViewportSize();
      return { deltaX: event.deltaX * width, deltaY: event.deltaY * height };
    }
    return { deltaX: event.deltaX, deltaY: event.deltaY };
  }

  /**
   * Wheel input, shaped for trackpads as well as mice:
   * - Ctrl+wheel / pinch always zooms around the cursor (Windows reports a pinch as Ctrl+wheel)
   * - plain wheel / two-finger swipe pans in "pan" mode, both axes (Shift+wheel pans sideways on a mouse)
   * - in "zoom" mode a vertical or sideways swipe zooms
   */
  private attachWheelHandler(): void {
    this.elements.container.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const { deltaX, deltaY } = this.readWheelDeltaInPixels(event);
        if (event.ctrlKey || event.metaKey || this.wheelBehaviour.mode === "zoom") {
          // A pinch or Ctrl+wheel zooms on the vertical delta. In Zoom mode a sideways two-finger
          // swipe zooms too (fingers right = in, left = out), whichever axis moved more.
          const isModifierZoom = event.ctrlKey || event.metaKey;
          const zoomDelta = isModifierZoom ? deltaY : pickDominantDelta(deltaX, deltaY);
          const zoomFactor = computeWheelZoomFactor(zoomDelta, this.wheelBehaviour.zoomSensitivity);
          this.setView(zoomAroundPoint(this.view, zoomFactor, this.getScreenPoint(event)));
          return;
        }
        // A mouse sends Shift+wheel as vertical delta only; treat it as sideways.
        const isShiftedMouseWheel = event.shiftKey && deltaX === 0;
        const panX = isShiftedMouseWheel ? deltaY : deltaX;
        const panY = isShiftedMouseWheel ? 0 : deltaY;
        this.setView({ ...this.view, offsetX: this.view.offsetX - panX, offsetY: this.view.offsetY - panY });
      },
      { passive: false },
    );
  }

  /** Tracks the Space key for Space+drag panning. */
  private attachKeyboardPanHandlers(): void {
    window.addEventListener("keydown", (event) => {
      if (event.code === "Space" && !isKeyboardOwnedByControl(event.target)) {
        if (!this.isSpaceHeld) {
          this.isSpaceHeld = true;
          this.refreshHoverCursor();
        }
        event.preventDefault();
      }
      const interaction = this.findToolInteraction();
      if (interaction && !isKeyboardOwnedByControl(event.target) && interaction.keyDown(event)) {
        event.preventDefault();
        this.requestRender();
      }
    });
    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") {
        this.isSpaceHeld = false;
        this.refreshHoverCursor();
      }
    });
    window.addEventListener("blur", () => {
      this.isSpaceHeld = false;
      this.refreshHoverCursor();
    });
  }

  /** Re-applies the hover cursor at the last known pointer position (after Space or a tool change). */
  private refreshHoverCursor(): void {
    if (this.lastHoverScreenPoint) {
      this.updateHoverCursor(this.lastHoverScreenPoint);
    }
  }

  /**
   * Registers what happens when an asset is dropped from the Assets panel.
   * @param handler - Receives the asset index and the drop point in document pixels.
   */
  setAssetDropHandler(handler: (assetIndex: number, documentPoint: Point) => void): void {
    this.assetDropHandler = handler;
  }

  /**
   * Lets a tool run its own pointer gestures and draw on the overlay.
   * Several can be added; each handles the tools it reports in handlesTool().
   * @param interaction - Selection tools, painting tools…
   */
  addToolInteraction(interaction: CanvasToolInteraction): void {
    this.toolInteractions.push(interaction);
    this.toolState.subscribe(() => {
      interaction.cancel();
      this.requestRender();
    });
  }

  /** @returns The interaction that handles the active tool, if any. */
  private findToolInteraction(): CanvasToolInteraction | undefined {
    const activeTool = this.toolState.getTool();
    return this.toolInteractions.find((interaction) => interaction.handlesTool(activeTool));
  }

  /** Passes a pointer release (or cancel) to the interaction that started the gesture. */
  private finishToolInteraction(interaction: CanvasToolInteraction, event: PointerEvent): void {
    if (event.type === "pointercancel") {
      interaction.cancel();
    } else {
      interaction.pointerUp(screenToDocument(this.view, this.getScreenPoint(event)), event);
    }
    this.requestRender();
  }

  /**
   * @param handler - Called with the document point of each Paint Bucket click.
   */
  setFillHandler(handler: (documentPoint: Point) => void): void {
    this.fillHandler = handler;
  }

  /**
   * @param handler - Called on a click with the Matching Colour Selection tool, with the click point and Shift/Alt state.
   */
  setColorSelectHandler(handler: (documentPoint: Point, modifiers: SelectionModifiers) => void): void {
    this.colorSelectHandler = handler;
  }

  /**
   * @param handler - Called with a message when a press was refused (locked layer, colour layer…).
   */
  setBlockedActionHandler(handler: (message: string) => void): void {
    this.blockedActionHandler = handler;
  }

  /**
   * @param handler - Cuts the selection to a new active layer for Move and Transform; returns it, or null when it cannot (and says why).
   */
  setSelectionLiftHandler(handler: () => LayerNode | null): void {
    this.selectionLiftHandler = handler;
  }

  /** Accepts image files dragged in from the OS and assets from the Assets panel. */
  private attachDropHandlers(): void {
    const container = this.elements.container;
    container.addEventListener("dragover", (event) => {
      const dragTypes = event.dataTransfer?.types ?? [];
      if (dragTypes.includes("Files") || dragTypes.includes(ASSET_DRAG_MIME_TYPE)) {
        event.preventDefault();
        container.classList.add("drag-over");
      }
    });
    container.addEventListener("dragleave", () => container.classList.remove("drag-over"));
    container.addEventListener("drop", (event) => {
      container.classList.remove("drag-over");
      const assetIndexText = event.dataTransfer?.getData(ASSET_DRAG_MIME_TYPE);
      if (assetIndexText && this.assetDropHandler) {
        event.preventDefault();
        const dropPoint = screenToDocument(this.view, this.getScreenPoint(event));
        this.assetDropHandler(Number(assetIndexText), dropPoint);
        return;
      }
      const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
      if (droppedFiles.length > 0) {
        event.preventDefault();
        this.onFilesDropped(droppedFiles);
      }
    });
  }
}

/**
 * @param deltaX - Horizontal wheel delta in pixels.
 * @param deltaY - Vertical wheel delta in pixels.
 * @returns The delta of whichever axis moved more (vertical on a tie).
 */
export function pickDominantDelta(deltaX: number, deltaY: number): number {
  return Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
}

/**
 * Zoom change for a Ctrl+wheel or pinch event. Proportional to the delta so a
 * pinch (many small deltas) and a mouse notch (one large delta) both feel
 * right: one standard notch gives exactly WHEEL_ZOOM_STEP at sensitivity 1.
 * @param deltaYInPixels - Vertical wheel delta; negative zooms in.
 * @param sensitivity - Speed multiplier from the settings (1 = default).
 * @returns Multiplier to apply to the zoom.
 */
export function computeWheelZoomFactor(deltaYInPixels: number, sensitivity = 1): number {
  const zoomFactor = Math.pow(WHEEL_ZOOM_STEP, (-deltaYInPixels / PIXELS_PER_WHEEL_NOTCH) * sensitivity);
  return Math.min(MAX_ZOOM_FACTOR_PER_WHEEL_EVENT, Math.max(1 / MAX_ZOOM_FACTOR_PER_WHEEL_EVENT, zoomFactor));
}

/**
 * Global shortcuts and Space-panning must not steal keys from a text field or
 * from anything inside a dialog (where Space/Enter press buttons).
 * @param target - Event target.
 * @returns True when keyboard input belongs to a text field or a dialog.
 */
export function isKeyboardOwnedByControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const isTextField = target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
  return isTextField || target.closest("dialog") !== null;
}

/**
 * @param event - Pointer event.
 * @returns The modifier keys relevant to transforms (Cmd counts as Ctrl on macOS).
 */
function readModifiers(event: PointerEvent): TransformModifiers {
  return { shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey || event.metaKey };
}
