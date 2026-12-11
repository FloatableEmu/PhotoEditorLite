/**
 * Mapping between document pixels and viewport (screen) pixels.
 * screen = document * zoom + offset. Values are in CSS pixels; the renderer
 * scales by devicePixelRatio itself.
 */
import type { Point } from "../document/geometry";

export interface ViewTransform {
  readonly zoom: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 32;

/**
 * @param view - Current view.
 * @param documentPoint - Point in document pixels.
 * @returns Point in viewport CSS pixels.
 */
export function documentToScreen(view: ViewTransform, documentPoint: Point): Point {
  return { x: documentPoint.x * view.zoom + view.offsetX, y: documentPoint.y * view.zoom + view.offsetY };
}

/**
 * @param view - Current view.
 * @param screenPoint - Point in viewport CSS pixels.
 * @returns Point in document pixels.
 */
export function screenToDocument(view: ViewTransform, screenPoint: Point): Point {
  return { x: (screenPoint.x - view.offsetX) / view.zoom, y: (screenPoint.y - view.offsetY) / view.zoom };
}

/**
 * Computes a view that centres the document and fits it inside the viewport
 * with a margin. Never zooms in past 100% so small images are not blurred.
 * @param documentWidth - Document width in pixels.
 * @param documentHeight - Document height in pixels.
 * @param viewportWidth - Viewport width in CSS pixels.
 * @param viewportHeight - Viewport height in CSS pixels.
 * @returns The fitted view.
 */
export function computeFitView(
  documentWidth: number,
  documentHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): ViewTransform {
  const marginPx = 24;
  const availableWidth = Math.max(1, viewportWidth - marginPx * 2);
  const availableHeight = Math.max(1, viewportHeight - marginPx * 2);
  const zoom = clampZoom(Math.min(1, availableWidth / documentWidth, availableHeight / documentHeight));
  return computeCenteredView(documentWidth, documentHeight, viewportWidth, viewportHeight, zoom);
}

/**
 * Centres the document in the viewport at a given zoom.
 * @returns The centred view.
 */
export function computeCenteredView(
  documentWidth: number,
  documentHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
): ViewTransform {
  return {
    zoom,
    offsetX: Math.round((viewportWidth - documentWidth * zoom) / 2),
    offsetY: Math.round((viewportHeight - documentHeight * zoom) / 2),
  };
}

/**
 * Zooms by a factor while keeping the document point under the cursor fixed.
 * @param view - Current view.
 * @param zoomFactor - Multiplier (>1 zooms in).
 * @param anchorScreenPoint - Cursor position in viewport CSS pixels.
 * @returns The new view.
 */
export function zoomAroundPoint(view: ViewTransform, zoomFactor: number, anchorScreenPoint: Point): ViewTransform {
  const nextZoom = clampZoom(view.zoom * zoomFactor);
  const anchorDocumentPoint = screenToDocument(view, anchorScreenPoint);
  return {
    zoom: nextZoom,
    offsetX: anchorScreenPoint.x - anchorDocumentPoint.x * nextZoom,
    offsetY: anchorScreenPoint.y - anchorDocumentPoint.y * nextZoom,
  };
}

/**
 * @param zoom - Requested zoom.
 * @returns Zoom limited to MIN_ZOOM..MAX_ZOOM.
 */
export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}
