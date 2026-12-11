/**
 * Owns the canvas viewport: sizing, zoom and pan, pointer interaction, the
 * selection outline overlay and file drops. Rendering is scheduled on demand
 * (one frame per change) instead of a continuous loop, so an idle editor uses
 * no CPU or GPU time.
 */
import type { Point } from "../document/geometry";
import type { DocumentStore } from "../document/document-store";
import { findLayerById } from "../document/document-model";
import { findTopmostLayerAtPoint, setActiveLayer, translateLayer } from "../document/layer-operations";
import type { WebGLRenderer } from "../render/webgl-renderer";
import {
  computeCenteredView,
  computeFitView,
  documentToScreen,
  screenToDocument,
  zoomAroundPoint,
  type ViewTransform,
} from "../render/view-transform";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Zoom multiplier per standard mouse-wheel notch. */
const WHEEL_ZOOM_STEP = 1.15;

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
    };

export class ViewportController {
  private view: ViewTransform = { zoom: 1, offsetX: 0, offsetY: 0 };
  private renderPending = false;
  private activeGesture: PointerGesture | null = null;
  private isSpaceHeld = false;
  private moveGestureSequence = 0;
  private readonly viewListeners = new Set<() => void>();

  /**
   * @param elements - DOM elements of the viewport.
   * @param store - Document store to read and edit.
   * @param renderer - Renderer bound to the canvas.
   * @param onFilesDropped - Called with image files dropped onto the viewport.
   */
  constructor(
    private readonly elements: ViewportElements,
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly onFilesDropped: (files: File[]) => void,
  ) {
    new ResizeObserver(() => this.handleResize()).observe(elements.container);
    this.attachPointerHandlers();
    this.attachWheelHandler();
    this.attachKeyboardPanHandlers();
    this.attachDropHandlers();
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

  /** Draws the active layer's outline in screen space on the SVG overlay. */
  private updateSelectionOutline(): void {
    const overlay = this.elements.overlay;
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    overlay.replaceChildren();
    if (!activeLayer || !activeLayer.visible) {
      return;
    }
    const outline = window.document.createElementNS(SVG_NAMESPACE, "polygon");
    const screenCorners = activeLayer.cornerQuad.map((corner) => documentToScreen(this.view, corner));
    outline.setAttribute("points", screenCorners.map((corner) => `${corner.x + 0.5},${corner.y + 0.5}`).join(" "));
    outline.setAttribute("class", "layer-outline");
    overlay.appendChild(outline);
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
  private getScreenPoint(event: PointerEvent | WheelEvent): Point {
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
      if (this.activeGesture?.pointerId === event.pointerId) {
        this.activeGesture = null;
        container.releasePointerCapture(event.pointerId);
      }
    };
    container.addEventListener("pointerup", finishGesture);
    container.addEventListener("pointercancel", finishGesture);
  }

  /** Starts a pan or a layer move. */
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
    const hitLayer = findTopmostLayerAtPoint(this.store.getDocument(), documentPoint);
    this.store.applyChange((document) => setActiveLayer(document, hitLayer ? hitLayer.id : null), { recordHistory: false });
    if (!hitLayer) {
      return;
    }
    this.moveGestureSequence += 1;
    this.activeGesture = {
      kind: "move-layer",
      coalesceKey: `move-${this.moveGestureSequence}`,
      pointerId: event.pointerId,
      layerId: hitLayer.id,
      startDocument: documentPoint,
      appliedDeltaX: 0,
      appliedDeltaY: 0,
    };
    this.elements.container.setPointerCapture(event.pointerId);
  }

  /** Continues the active gesture. */
  private handlePointerMove(event: PointerEvent): void {
    const gesture = this.activeGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      return;
    }
    const screenPoint = this.getScreenPoint(event);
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

  /** Accepts image files dragged in from the OS. */
  private attachDropHandlers(): void {
    const container = this.elements.container;
    container.addEventListener("dragover", (event) => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        container.classList.add("drag-over");
      }
    });
    container.addEventListener("dragleave", () => container.classList.remove("drag-over"));
    container.addEventListener("drop", (event) => {
      container.classList.remove("drag-over");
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
