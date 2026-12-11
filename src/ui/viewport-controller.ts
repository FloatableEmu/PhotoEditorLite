/**
 * Owns the canvas viewport: sizing, zoom and pan, pointer interaction, the
 * selection outline overlay and file drops. Rendering is scheduled on demand
 * (one frame per change) instead of a continuous loop, so an idle editor uses
 * no CPU or GPU time.
 */
import { createQuadFromRect, isPointInsideQuad, type Point, type Quad, type Rect } from "../document/geometry";
import type { ImageLayer } from "../document/document-model";
import { applyLayerCrop, cropLayerFromHandle, resizeCanvasCropRect, roundCanvasRect } from "../document/crop-operations";
import { getHandlePosition, listTransformHandles, type TransformHandle } from "../document/transform-math";
import type { DocumentStore } from "../document/document-store";
import { findLayerById } from "../document/document-model";
import { findTopmostLayerAtPoint, setActiveLayer, setLayerQuad, translateLayer } from "../document/layer-operations";
import type { WebGLRenderer } from "../render/webgl-renderer";
import {
  computeCenteredView,
  computeFitView,
  documentToScreen,
  screenToDocument,
  zoomAroundPoint,
  type ViewTransform,
} from "../render/view-transform";
import type { ToolState } from "./tool-state";
import { ASSET_DRAG_MIME_TYPE } from "./asset-panel";
import {
  chooseCursorForTarget,
  classifyTransformPress,
  computeTransformedQuad,
  findHandleAtScreenPoint,
  type TransformAction,
  type TransformModifiers,
} from "./transform-interaction";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Zoom multiplier per standard mouse-wheel notch. */
const WHEEL_ZOOM_STEP = 1.15;
/** Half the side length of a drawn transform handle, in screen pixels. */
const HANDLE_DRAW_HALF_SIZE_PX = 4;

/** Elements the controller manages. */
export interface ViewportElements {
  readonly container: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly overlay: SVGSVGElement;
  readonly dropHint: HTMLElement;
}

/** In-progress pointer gesture. */
type PointerGesture =
  | { readonly kind: "pan"; readonly pointerId: number; readonly startScreen: Point; readonly startView: ViewTransform }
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
      /** Adjusting the canvas crop box: a handle, the whole box (handle null), or a new box. */
      readonly kind: "canvas-crop";
      readonly pointerId: number;
      readonly handle: TransformHandle | null;
      readonly startRect: Rect;
      readonly dragStart: Point;
      /** Box before the press, restored if a click does not drag out a new box. */
      readonly previousRect: Rect;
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
      readonly startQuad: Quad;
      readonly dragStart: Point;
    };

export class ViewportController {
  private view: ViewTransform = { zoom: 1, offsetX: 0, offsetY: 0 };
  private renderPending = false;
  private activeGesture: PointerGesture | null = null;
  private isSpaceHeld = false;
  /** Increments per drag so each drag is exactly one undo step. */
  private gestureSequence = 0;
  private readonly viewListeners = new Set<() => void>();
  /** Handles assets dragged in from the Assets panel. */
  private assetDropHandler: ((assetIndex: number, documentPoint: Point) => void) | null = null;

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
    toolState.subscribe(() => this.requestRender());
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
    this.renderer.renderViewport(document, this.view, window.devicePixelRatio || 1);
    this.updateSelectionOutline();
    this.elements.dropHint.hidden = document.layers.length > 0;
  }

  /**
   * Redraws the SVG overlay: the canvas crop box while cropping the canvas,
   * otherwise the active layer's outline (with handles for Transform and
   * layer Crop).
   */
  private updateSelectionOutline(): void {
    const overlay = this.elements.overlay;
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    overlay.replaceChildren();
    const pendingCanvasCrop = this.toolState.getPendingCanvasCrop();
    if (this.toolState.getTool() === "crop" && pendingCanvasCrop) {
      this.drawCanvasCropBox(pendingCanvasCrop);
      return;
    }
    if (!activeLayer || !activeLayer.visible) {
      return;
    }
    const outline = window.document.createElementNS(SVG_NAMESPACE, "polygon");
    const screenCorners = activeLayer.cornerQuad.map((corner) => documentToScreen(this.view, corner));
    outline.setAttribute("points", screenCorners.map((corner) => `${corner.x + 0.5},${corner.y + 0.5}`).join(" "));
    outline.setAttribute("class", "layer-outline");
    overlay.appendChild(outline);
    if (this.toolState.getTool() !== "move") {
      this.drawTransformHandles(activeLayer.cornerQuad);
    }
  }

  /**
   * Dims everything outside the crop box, outlines it and draws its handles.
   * @param cropRect - Crop box in document pixels.
   */
  private drawCanvasCropBox(cropRect: Rect): void {
    const { width, height } = this.getViewportSize();
    const topLeft = documentToScreen(this.view, { x: cropRect.x, y: cropRect.y });
    const bottomRight = documentToScreen(this.view, { x: cropRect.x + cropRect.width, y: cropRect.y + cropRect.height });
    const shade = window.document.createElementNS(SVG_NAMESPACE, "path");
    // Outer viewport rectangle with the crop box cut out (even-odd fill).
    shade.setAttribute(
      "d",
      `M0 0H${width}V${height}H0Z M${topLeft.x} ${topLeft.y}H${bottomRight.x}V${bottomRight.y}H${topLeft.x}Z`,
    );
    shade.setAttribute("class", "crop-shade");
    const outline = window.document.createElementNS(SVG_NAMESPACE, "rect");
    outline.setAttribute("x", String(topLeft.x + 0.5));
    outline.setAttribute("y", String(topLeft.y + 0.5));
    outline.setAttribute("width", String(Math.max(0, bottomRight.x - topLeft.x)));
    outline.setAttribute("height", String(Math.max(0, bottomRight.y - topLeft.y)));
    outline.setAttribute("class", "layer-outline");
    this.elements.overlay.append(shade, outline);
    this.drawTransformHandles(createQuadFromRect(cropRect));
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
  }

  /** @returns Viewport size in CSS pixels. */
  private getViewportSize(): { width: number; height: number } {
    const bounds = this.elements.container.getBoundingClientRect();
    return { width: bounds.width, height: bounds.height };
  }

  /** Replaces the view, redraws and notifies listeners. */
  private setView(nextView: ViewTransform): void {
    this.view = nextView;
    this.requestRender();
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
   * Pointer handling: middle button or Space+left pans; left button selects
   * the topmost layer under the cursor and drags it.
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
        if (finishedGesture.kind === "canvas-crop") {
          this.settleCanvasCropBox(finishedGesture);
        }
      }
    };
    container.addEventListener("pointerup", finishGesture);
    container.addEventListener("pointercancel", finishGesture);
  }

  /** Starts a pan, a transform, or a layer move, depending on the tool and target. */
  private handlePointerDown(event: PointerEvent): void {
    if (this.activeGesture) {
      return;
    }
    const screenPoint = this.getScreenPoint(event);
    const wantsPan = event.button === 1 || (event.button === 0 && this.isSpaceHeld);
    if (wantsPan) {
      event.preventDefault();
      this.activeGesture = { kind: "pan", pointerId: event.pointerId, startScreen: screenPoint, startView: this.view };
      this.elements.container.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0) {
      return;
    }
    const documentPoint = screenToDocument(this.view, screenPoint);
    if (this.toolState.getTool() === "transform" && this.tryStartTransformGesture(event, screenPoint, documentPoint)) {
      return;
    }
    if (this.toolState.getTool() === "crop") {
      this.handleCropPointerDown(event, screenPoint, documentPoint);
      return;
    }
    const hitLayer = findTopmostLayerAtPoint(this.store.getDocument(), documentPoint);
    // Selecting is not an undo step of its own.
    this.store.applyChange((document) => setActiveLayer(document, hitLayer ? hitLayer.id : null), { recordHistory: false });
    if (hitLayer) {
      this.startMoveGesture(event.pointerId, hitLayer.id, documentPoint);
    }
  }

  /**
   * With the Transform tool, a press on the active layer's box starts a
   * transform (handles, rotate zone) or a move (inside), even when another
   * layer is drawn on top of it.
   * @returns True when a gesture was started.
   */
  private tryStartTransformGesture(event: PointerEvent, screenPoint: Point, documentPoint: Point): boolean {
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (!activeLayer || !activeLayer.visible) {
      return false;
    }
    const target = classifyTransformPress(
      activeLayer.cornerQuad,
      this.view,
      screenPoint,
      documentPoint,
      this.toolState.getTransformMode(),
      readModifiers(event),
    );
    if (!target) {
      return false;
    }
    if (target.action === "move") {
      this.startMoveGesture(event.pointerId, activeLayer.id, documentPoint);
      return true;
    }
    this.gestureSequence += 1;
    this.activeGesture = {
      kind: "transform",
      pointerId: event.pointerId,
      layerId: activeLayer.id,
      coalesceKey: `transform-${this.gestureSequence}`,
      action: target.action,
      handle: target.handle,
      startQuad: activeLayer.cornerQuad,
      dragStart: documentPoint,
    };
    this.elements.container.setPointerCapture(event.pointerId);
    return true;
  }

  /**
   * Crop tool press.
   * Canvas target: a handle resizes the box, inside moves it, outside starts a new box.
   * Layer target: a handle of the active layer crops it; elsewhere selects a layer.
   */
  private handleCropPointerDown(event: PointerEvent, screenPoint: Point, documentPoint: Point): void {
    const pendingCanvasCrop = this.toolState.getPendingCanvasCrop();
    if (this.toolState.getCropTarget() === "canvas" && pendingCanvasCrop) {
      const cropQuad = createQuadFromRect(pendingCanvasCrop);
      const grabbedHandle = findHandleAtScreenPoint(cropQuad, this.view, screenPoint);
      const pressedInside = !grabbedHandle && isPointInsideQuad(cropQuad, documentPoint);
      const startRect = grabbedHandle || pressedInside ? pendingCanvasCrop : { x: documentPoint.x, y: documentPoint.y, width: 0, height: 0 };
      // A new box is drawn by dragging its bottom-right corner from the press point.
      const handle: TransformHandle | null = grabbedHandle ?? (pressedInside ? null : { kind: "corner", index: 2 });
      this.activeGesture = {
        kind: "canvas-crop",
        pointerId: event.pointerId,
        handle,
        startRect,
        dragStart: documentPoint,
        previousRect: pendingCanvasCrop,
      };
      this.elements.container.setPointerCapture(event.pointerId);
      return;
    }
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    const grabbedHandle = activeLayer?.visible ? findHandleAtScreenPoint(activeLayer.cornerQuad, this.view, screenPoint) : null;
    if (activeLayer && grabbedHandle) {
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
    const hitLayer = findTopmostLayerAtPoint(document, documentPoint);
    this.store.applyChange((currentDocument) => setActiveLayer(currentDocument, hitLayer ? hitLayer.id : null), {
      recordHistory: false,
    });
  }

  /**
   * Snaps the crop box to whole pixels when a drag ends. A click that did not
   * drag out a box (smaller than 2px) keeps the previous box.
   */
  private settleCanvasCropBox(gesture: Extract<PointerGesture, { kind: "canvas-crop" }>): void {
    const finalRect = this.toolState.getPendingCanvasCrop();
    if (!finalRect) {
      return;
    }
    const isTooSmall = Math.abs(finalRect.width) < 2 || Math.abs(finalRect.height) < 2;
    this.toolState.setPendingCanvasCrop(isTooSmall ? gesture.previousRect : roundCanvasRect(finalRect));
  }

  /** Continues a canvas or layer crop drag. */
  private continueCropGesture(gesture: Extract<PointerGesture, { kind: "canvas-crop" | "layer-crop" }>, pointer: Point): void {
    if (gesture.kind === "layer-crop") {
      const cropResult = cropLayerFromHandle(gesture.startLayer, gesture.handle, pointer);
      if (cropResult) {
        this.store.applyChange((document) => applyLayerCrop(document, gesture.layerId, cropResult), {
          coalesceKey: gesture.coalesceKey,
        });
      }
      return;
    }
    const nextRect = gesture.handle
      ? resizeCanvasCropRect(gesture.startRect, gesture.handle, pointer)
      : {
          ...gesture.startRect,
          x: gesture.startRect.x + pointer.x - gesture.dragStart.x,
          y: gesture.startRect.y + pointer.y - gesture.dragStart.y,
        };
    this.toolState.setPendingCanvasCrop(nextRect);
  }

  /** Begins dragging a layer by whole pixels. */
  private startMoveGesture(pointerId: number, layerId: string, documentPoint: Point): void {
    this.gestureSequence += 1;
    this.activeGesture = {
      kind: "move-layer",
      pointerId,
      layerId,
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
      this.updateHoverCursor(screenPoint);
      return;
    }
    if (gesture.pointerId !== event.pointerId) {
      return;
    }
    if (gesture.kind === "canvas-crop" || gesture.kind === "layer-crop") {
      this.continueCropGesture(gesture, screenToDocument(this.view, screenPoint));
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
      this.store.applyChange((document) => setLayerQuad(document, gesture.layerId, transformedQuad), {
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
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (this.toolState.getTool() === "crop") {
      container.style.cursor = "crosshair";
      return;
    }
    if (this.toolState.getTool() !== "transform" || !activeLayer || !activeLayer.visible) {
      container.style.cursor = "default";
      return;
    }
    const target = classifyTransformPress(
      activeLayer.cornerQuad,
      this.view,
      screenPoint,
      screenToDocument(this.view, screenPoint),
      this.toolState.getTransformMode(),
      { shiftKey: false, altKey: false, ctrlKey: false },
    );
    container.style.cursor = chooseCursorForTarget(target);
  }

  /** Mouse wheel zooms around the cursor. */
  private attachWheelHandler(): void {
    this.elements.container.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const zoomFactor = event.deltaY < 0 ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
        this.setView(zoomAroundPoint(this.view, zoomFactor, this.getScreenPoint(event)));
      },
      { passive: false },
    );
  }

  /** Tracks the Space key for Space+drag panning. */
  private attachKeyboardPanHandlers(): void {
    window.addEventListener("keydown", (event) => {
      if (event.code === "Space" && !isTextEntryTarget(event.target)) {
        this.isSpaceHeld = true;
        event.preventDefault();
      }
    });
    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") {
        this.isSpaceHeld = false;
      }
    });
    window.addEventListener("blur", () => {
      this.isSpaceHeld = false;
    });
  }

  /**
   * Registers what happens when an asset is dropped from the Assets panel.
   * @param handler - Receives the asset index and the drop point in document pixels.
   */
  setAssetDropHandler(handler: (assetIndex: number, documentPoint: Point) => void): void {
    this.assetDropHandler = handler;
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
 * @param target - Event target.
 * @returns True when keyboard input belongs to a text field.
 */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

/**
 * @param event - Pointer event.
 * @returns The modifier keys relevant to transforms (Cmd counts as Ctrl on macOS).
 */
function readModifiers(event: PointerEvent): TransformModifiers {
  return { shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey || event.metaKey };
}
