/**
 * Pointer and keyboard handling for Shaped Select (S) and Brush Select (Q):
 * tracks the gesture, draws its live preview on the SVG overlay, and hands
 * the finished shape to the SelectionController as a canvas mask.
 *
 * - Rectangle / Ellipse: drag. Shift keeps it square / circular, Alt draws from the centre.
 * - Lasso: drag freehand; releasing closes the shape.
 * - Polygon: click each corner. Double-click, Enter, or a click on the first
 *   corner closes it; Backspace removes the last corner; Escape cancels.
 * - Brush Select: paint; [ and ] change the size.
 * - Ctrl+click (either tool) picks the "Only a colour" swatch colour from the active layer.
 *
 * Modifiers held when a gesture starts choose how it combines with the
 * current selection (Shift adds, Alt subtracts, both intersect).
 */
import type { Point } from "../document/geometry";
import {
  computeDragRect,
  createEllipsePolygon,
  createRectanglePolygon,
  placeDabsAlongPath,
  rasterizePolygon,
  stampDabs,
  type SelectionShape,
} from "../document/selection-shapes";
import type { DocumentStore } from "../document/document-store";
import type { ToolKind } from "./tool-state";
import type { SelectionController, SelectionModifiers } from "./selection-controller";
import { readWholeNumberInput } from "./form-inputs";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** A polygon closes when a click lands this close (screen pixels) to its first corner. */
const POLYGON_CLOSE_DISTANCE_PX = 8;
/** Brush Select dab spacing as a fraction of the brush size. */
const BRUSH_SPACING_FRACTION = 0.15;
const DEFAULT_BRUSH_SIZE_PX = 30;
const MAX_BRUSH_SIZE_PX = 500;
const DEFAULT_BRUSH_HARDNESS_PERCENT = 100;

/** How the viewport talks to a tool that owns its own pointer gestures. */
export interface CanvasToolInteraction {
  /** @returns True when this object handles the given tool. */
  handlesTool(tool: ToolKind): boolean;
  /**
   * @returns True to capture the pointer until pointerUp (a drag); false for a click that needs no capture.
   */
  pointerDown(documentPoint: Point, event: PointerEvent): boolean;
  /** Pointer moved, pressed or not. */
  pointerMove(documentPoint: Point, event: PointerEvent): void;
  /** The captured pointer was released. */
  pointerUp(documentPoint: Point, event: PointerEvent): void;
  /** @returns True when the key was used (the caller then prevents its default). */
  keyDown(event: KeyboardEvent): boolean;
  /** Drops any gesture in progress (tool switched, pointer cancelled). */
  cancel(): void;
  /** Draws the gesture preview. */
  drawOverlay(overlay: SVGSVGElement, documentToScreen: (documentPoint: Point) => Point, zoom: number): void;
}

/** A drag in progress. */
type SelectionDrag =
  | { readonly kind: "box"; readonly shape: "rectangle" | "ellipse"; readonly start: Point; current: Point; keepSquare: boolean; fromCentre: boolean; readonly modifiers: SelectionModifiers }
  | { readonly kind: "path"; readonly tool: "lasso" | "brush"; readonly points: Point[]; readonly modifiers: SelectionModifiers };

export class SelectionInteraction implements CanvasToolInteraction {
  private drag: SelectionDrag | null = null;
  /** Corners of a polygon being clicked out, and the modifiers held at its first click. */
  private polygonPoints: Point[] = [];
  private polygonModifiers: SelectionModifiers = { isShiftHeld: false, isAltHeld: false };
  private hoverPoint: Point | null = null;
  /** Screen zoom at the last overlay draw, to measure "close to the first corner" in screen pixels. */
  private lastZoom = 1;

  /**
   * @param store - Document store (canvas size).
   * @param controller - Turns finished shapes into selection changes.
   * @param optionsBar - Holds the shape buttons and brush inputs.
   * @param getTool - Returns the active tool.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly controller: SelectionController,
    private readonly optionsBar: HTMLElement,
    private readonly getTool: () => ToolKind,
  ) {
    this.bindShapeButtons();
  }

  handlesTool(tool: ToolKind): boolean {
    return tool === "shape-select" || tool === "brush-select";
  }

  pointerDown(documentPoint: Point, event: PointerEvent): boolean {
    if (event.ctrlKey || event.metaKey) {
      this.controller.pickLimitColourAt(documentPoint);
      return false;
    }
    const modifiers = { isShiftHeld: event.shiftKey, isAltHeld: event.altKey };
    if (this.getTool() === "brush-select") {
      this.drag = { kind: "path", tool: "brush", points: [documentPoint], modifiers };
      return true;
    }
    const shape = this.readShape();
    if (shape === "polygon") {
      this.addPolygonPoint(documentPoint, event.detail >= 2, modifiers);
      return false;
    }
    this.cancelPolygon();
    this.drag =
      shape === "lasso"
        ? { kind: "path", tool: "lasso", points: [documentPoint], modifiers }
        : { kind: "box", shape, start: documentPoint, current: documentPoint, keepSquare: event.shiftKey, fromCentre: event.altKey, modifiers };
    return true;
  }

  pointerMove(documentPoint: Point, event: PointerEvent): void {
    this.hoverPoint = documentPoint;
    const drag = this.drag;
    if (drag?.kind === "box") {
      drag.current = documentPoint;
      drag.keepSquare = event.shiftKey;
      drag.fromCentre = event.altKey;
    } else if (drag?.kind === "path") {
      drag.points.push(documentPoint);
    }
  }

  pointerUp(documentPoint: Point, event: PointerEvent): void {
    this.pointerMove(documentPoint, event);
    const drag = this.drag;
    this.drag = null;
    if (!drag) {
      return;
    }
    if (drag.kind === "box") {
      const dragRect = computeDragRect(drag.start, drag.current, drag.keepSquare, drag.fromCentre);
      const polygon = drag.shape === "rectangle" ? createRectanglePolygon(dragRect) : createEllipsePolygon(dragRect);
      const centre = { x: dragRect.x + dragRect.width / 2, y: dragRect.y + dragRect.height / 2 };
      this.commitPolygon(polygon, drag.start, centre, drag.modifiers);
    } else if (drag.tool === "lasso") {
      this.commitPolygon(drag.points, drag.points[0]!, drag.points[0]!, drag.modifiers);
    } else {
      this.commitBrushStroke(drag.points, drag.modifiers);
    }
  }

  keyDown(event: KeyboardEvent): boolean {
    if (this.getTool() === "brush-select" && (event.key === "[" || event.key === "]")) {
      this.stepBrushSize(event.key === "]" ? 1 : -1);
      return true;
    }
    if (this.polygonPoints.length === 0) {
      return false;
    }
    if (event.key === "Enter") {
      this.closePolygon();
      return true;
    }
    if (event.key === "Escape") {
      this.cancelPolygon();
      return true;
    }
    if (event.key === "Backspace") {
      this.polygonPoints.pop();
      return true;
    }
    return false;
  }

  cancel(): void {
    this.drag = null;
    this.hoverPoint = null;
    this.cancelPolygon();
  }

  drawOverlay(overlay: SVGSVGElement, documentToScreen: (documentPoint: Point) => Point, zoom: number): void {
    this.lastZoom = zoom;
    const drag = this.drag;
    if (drag?.kind === "box") {
      const dragRect = computeDragRect(drag.start, drag.current, drag.keepSquare, drag.fromCentre);
      const polygon = drag.shape === "rectangle" ? createRectanglePolygon(dragRect) : createEllipsePolygon(dragRect);
      appendPolyline(overlay, polygon.map(documentToScreen), true, "selection-preview");
    } else if (drag?.kind === "path" && drag.tool === "lasso") {
      appendPolyline(overlay, drag.points.map(documentToScreen), false, "selection-preview");
    } else if (drag?.kind === "path" && drag.tool === "brush") {
      const strokeLine = appendPolyline(overlay, drag.points.map(documentToScreen), false, "brush-select-preview");
      strokeLine.style.strokeWidth = `${Math.max(1, this.readBrushSize() * zoom)}px`;
    }
    if (this.polygonPoints.length > 0) {
      const openPoints = this.hoverPoint ? [...this.polygonPoints, this.hoverPoint] : this.polygonPoints;
      appendPolyline(overlay, openPoints.map(documentToScreen), false, "selection-preview");
    }
    if (this.getTool() === "brush-select" && this.hoverPoint) {
      appendCircle(overlay, documentToScreen(this.hoverPoint), Math.max(1, (this.readBrushSize() / 2) * zoom), "brush-cursor");
    }
  }

  /** Adds a polygon corner, or closes the polygon on a double-click or a click on its first corner. */
  private addPolygonPoint(documentPoint: Point, isDoubleClick: boolean, modifiers: SelectionModifiers): void {
    if (this.polygonPoints.length === 0) {
      this.polygonModifiers = modifiers;
      this.polygonPoints.push(documentPoint);
      return;
    }
    const firstPoint = this.polygonPoints[0]!;
    const screenDistanceToFirst = Math.hypot(documentPoint.x - firstPoint.x, documentPoint.y - firstPoint.y) * this.lastZoom;
    if (isDoubleClick || (this.polygonPoints.length >= 3 && screenDistanceToFirst <= POLYGON_CLOSE_DISTANCE_PX)) {
      this.closePolygon();
      return;
    }
    this.polygonPoints.push(documentPoint);
  }

  /** Commits the clicked polygon (needs at least three corners). */
  private closePolygon(): void {
    const points = this.polygonPoints;
    const modifiers = this.polygonModifiers;
    this.cancelPolygon();
    if (points.length >= 3) {
      this.commitPolygon(points, points[0]!, points[0]!, modifiers);
    }
  }

  private cancelPolygon(): void {
    this.polygonPoints = [];
  }

  /**
   * Rasterizes a closed shape and passes it on. A shape with no area (a
   * click without a drag) deselects in New mode, as in Photoshop.
   */
  private commitPolygon(polygon: readonly Point[], samplePoint: Point, seedPoint: Point, modifiers: SelectionModifiers): void {
    const document = this.store.getDocument();
    const shapeMask = rasterizePolygon(polygon, document.widthPx, document.heightPx);
    this.controller.commitShapeMask(shapeMask, { samplePoint, seedPoint, modifiers, colourLimitInputId: "#shape-color-limit" });
  }

  /** Stamps the stroke's dabs into a mask and passes it on. */
  private commitBrushStroke(points: readonly Point[], modifiers: SelectionModifiers): void {
    const document = this.store.getDocument();
    const brushSize = this.readBrushSize();
    const hardness = readWholeNumberInput(this.optionsBar.querySelector("#brush-select-hardness"), 0, 100, DEFAULT_BRUSH_HARDNESS_PERCENT) / 100;
    const strokeMask = new Uint8Array(document.widthPx * document.heightPx);
    const dabs = placeDabsAlongPath(points, brushSize * BRUSH_SPACING_FRACTION);
    stampDabs(strokeMask, document.widthPx, document.heightPx, dabs, brushSize, hardness);
    this.controller.commitShapeMask(strokeMask, { samplePoint: points[0]!, seedPoint: points[0]!, modifiers, colourLimitInputId: "#brush-color-limit" });
  }

  /** @returns The shape whose button is pressed. */
  private readShape(): SelectionShape {
    const shape = this.optionsBar.querySelector<HTMLElement>("[data-select-shape].selected")?.dataset.selectShape;
    return shape === "ellipse" || shape === "lasso" || shape === "polygon" ? shape : "rectangle";
  }

  /** @returns Brush Select size in document pixels. */
  private readBrushSize(): number {
    return readWholeNumberInput(this.optionsBar.querySelector("#brush-select-size"), 1, MAX_BRUSH_SIZE_PX, DEFAULT_BRUSH_SIZE_PX);
  }

  /** Grows or shrinks the brush by about 10% per key press. */
  private stepBrushSize(direction: 1 | -1): void {
    const sizeInput = this.optionsBar.querySelector<HTMLInputElement>("#brush-select-size");
    if (!sizeInput) {
      return;
    }
    const currentSize = this.readBrushSize();
    const step = Math.max(1, Math.round(currentSize * 0.1));
    sizeInput.value = String(Math.min(MAX_BRUSH_SIZE_PX, Math.max(1, currentSize + direction * step)));
  }

  /** Makes the shape buttons act as one radio group; switching shape drops an unfinished polygon. */
  private bindShapeButtons(): void {
    const shapeButtons = [...this.optionsBar.querySelectorAll<HTMLElement>("[data-select-shape]")];
    for (const shapeButton of shapeButtons) {
      shapeButton.addEventListener("click", () => {
        for (const otherButton of shapeButtons) {
          otherButton.classList.toggle("selected", otherButton === shapeButton);
        }
        this.cancelPolygon();
      });
    }
  }
}

/**
 * Adds a polyline (or closed polygon) to the overlay.
 * @returns The new element.
 */
function appendPolyline(overlay: SVGSVGElement, screenPoints: readonly Point[], isClosed: boolean, className: string): SVGElement {
  const element = window.document.createElementNS(SVG_NAMESPACE, isClosed ? "polygon" : "polyline");
  element.setAttribute("points", screenPoints.map((point) => `${point.x + 0.5},${point.y + 0.5}`).join(" "));
  element.setAttribute("class", className);
  overlay.appendChild(element);
  return element;
}

/** Adds a circle outline to the overlay. */
function appendCircle(overlay: SVGSVGElement, centre: Point, radius: number, className: string): void {
  const circle = window.document.createElementNS(SVG_NAMESPACE, "circle");
  circle.setAttribute("cx", String(centre.x));
  circle.setAttribute("cy", String(centre.y));
  circle.setAttribute("r", String(radius));
  circle.setAttribute("class", className);
  overlay.appendChild(circle);
}
