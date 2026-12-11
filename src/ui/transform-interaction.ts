/**
 * Decides what a pointer press means for the Transform tool (which handle,
 * rotate zone, move) and turns pointer motion into a new layer quad. Hit
 * testing happens in screen pixels so handles are the same size at any zoom.
 */
import { isPointInsideQuad, type Point, type Quad } from "../document/geometry";
import {
  distortQuad,
  getHandlePosition,
  listTransformHandles,
  rotateQuadByDrag,
  scaleQuadFromHandle,
  skewQuadEdge,
  type TransformHandle,
} from "../document/transform-math";
import { documentToScreen, type ViewTransform } from "../render/view-transform";
import type { TransformMode } from "./tool-state";

/** Grab radius around a handle, in screen pixels. */
export const HANDLE_HIT_RADIUS_PX = 8;
/** Distance outside the box that still starts a rotation, in screen pixels. */
export const ROTATE_ZONE_PX = 48;

/** What a transform drag does. */
export type TransformAction = "scale" | "rotate" | "skew" | "distort" | "move";

/** Result of hit testing a press against the active layer's transform box. */
export interface TransformTarget {
  readonly action: TransformAction;
  readonly handle: TransformHandle | null;
}

/** Modifier keys relevant to transforms. */
export interface TransformModifiers {
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
}

/**
 * Finds the handle closest to a screen point, within the grab radius.
 * @param quad - Active layer quad.
 * @param view - Current view.
 * @param screenPoint - Pointer position in viewport CSS pixels.
 * @returns The handle, or null.
 */
export function findHandleAtScreenPoint(quad: Quad, view: ViewTransform, screenPoint: Point): TransformHandle | null {
  let closestHandle: TransformHandle | null = null;
  let closestDistance = HANDLE_HIT_RADIUS_PX;
  for (const handle of listTransformHandles()) {
    const handleScreen = documentToScreen(view, getHandlePosition(quad, handle));
    const distance = Math.hypot(handleScreen.x - screenPoint.x, handleScreen.y - screenPoint.y);
    // "<=" lets corners (listed first) win ties against edges.
    if (distance <= closestDistance && (closestHandle === null || distance < closestDistance)) {
      closestHandle = handle;
      closestDistance = distance;
    }
  }
  return closestHandle;
}

/**
 * Classifies a press on the transform box.
 * @param quad - Active layer quad.
 * @param view - Current view.
 * @param screenPoint - Pointer position in viewport CSS pixels.
 * @param documentPoint - Same position in document pixels.
 * @param mode - Active transform mode.
 * @param modifiers - Keys held at press time.
 * @returns The action to start, or null when the press is away from the box.
 */
export function classifyTransformPress(
  quad: Quad,
  view: ViewTransform,
  screenPoint: Point,
  documentPoint: Point,
  mode: TransformMode,
  modifiers: TransformModifiers,
): TransformTarget | null {
  const handle = findHandleAtScreenPoint(quad, view, screenPoint);
  if (handle) {
    return { action: chooseHandleAction(handle, mode, modifiers), handle };
  }
  if (isPointInsideQuad(quad, documentPoint)) {
    return { action: "move", handle: null };
  }
  if (computeScreenDistanceToQuad(quad, view, screenPoint) <= ROTATE_ZONE_PX) {
    return { action: "rotate", handle: null };
  }
  return null;
}

/**
 * Maps a handle grab to an action according to the mode and modifier keys.
 */
function chooseHandleAction(handle: TransformHandle, mode: TransformMode, modifiers: TransformModifiers): TransformAction {
  switch (mode) {
    case "rotate":
      return "rotate";
    case "distort":
      return "distort";
    case "skew":
      return handle.kind === "edge" ? "skew" : "scale";
    case "free":
      if (modifiers.ctrlKey) {
        return handle.kind === "corner" ? "distort" : "skew";
      }
      return "scale";
  }
}

/**
 * Computes the quad for the current pointer position of a transform drag.
 * Moves are handled by the move gesture and are not computed here.
 * @param action - What the drag does.
 * @param handle - Grabbed handle (null for rotate-zone drags).
 * @param startQuad - Quad when the drag began.
 * @param dragStart - Pointer position at press time, document pixels.
 * @param pointer - Current pointer position, document pixels.
 * @param modifiers - Keys currently held.
 * @returns The new quad.
 */
export function computeTransformedQuad(
  action: Exclude<TransformAction, "move">,
  handle: TransformHandle | null,
  startQuad: Quad,
  dragStart: Point,
  pointer: Point,
  modifiers: TransformModifiers,
): Quad {
  switch (action) {
    case "rotate":
      return rotateQuadByDrag(startQuad, dragStart, pointer, modifiers.shiftKey);
    case "scale":
      return handle ? scaleQuadFromHandle(startQuad, handle, pointer, modifiers.shiftKey, modifiers.altKey) : startQuad;
    case "skew":
      return handle?.kind === "edge" ? skewQuadEdge(startQuad, handle.index, dragStart, pointer) : startQuad;
    case "distort":
      return handle ? distortQuad(startQuad, handle, dragStart, pointer) : startQuad;
  }
}

/**
 * Picks a CSS cursor that hints at what pressing here would do.
 * @param target - Hit test result, or null.
 * @returns CSS cursor value.
 */
export function chooseCursorForTarget(target: TransformTarget | null): string {
  if (!target) {
    return "default";
  }
  const cursorByAction: Record<TransformAction, string> = {
    move: "move",
    rotate: "grab",
    scale: "crosshair",
    skew: "ew-resize",
    distort: "crosshair",
  };
  return cursorByAction[target.action];
}

/**
 * Shortest screen distance from a point to the quad's outline.
 */
function computeScreenDistanceToQuad(quad: Quad, view: ViewTransform, screenPoint: Point): number {
  const screenCorners = quad.map((corner) => documentToScreen(view, corner));
  let shortestDistance = Number.POSITIVE_INFINITY;
  for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
    const segmentStart = screenCorners[cornerIndex]!;
    const segmentEnd = screenCorners[(cornerIndex + 1) % 4]!;
    shortestDistance = Math.min(shortestDistance, distanceToSegment(screenPoint, segmentStart, segmentEnd));
  }
  return shortestDistance;
}

/** Distance from a point to a line segment. */
function distanceToSegment(point: Point, segmentStart: Point, segmentEnd: Point): number {
  const segmentX = segmentEnd.x - segmentStart.x;
  const segmentY = segmentEnd.y - segmentStart.y;
  const lengthSquared = segmentX * segmentX + segmentY * segmentY;
  const projection =
    lengthSquared === 0 ? 0 : ((point.x - segmentStart.x) * segmentX + (point.y - segmentStart.y) * segmentY) / lengthSquared;
  const clampedProjection = Math.min(1, Math.max(0, projection));
  return Math.hypot(point.x - (segmentStart.x + clampedProjection * segmentX), point.y - (segmentStart.y + clampedProjection * segmentY));
}
