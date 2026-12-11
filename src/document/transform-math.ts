/**
 * Pure quad math for the Transform tool. Every function takes the quad as it
 * was when the drag started plus the current pointer position, and returns a
 * brand-new quad. Recomputing from the start quad (instead of applying small
 * increments) means no rounding drift, however long the drag.
 *
 * Corner order everywhere: 0 top-left, 1 top-right, 2 bottom-right,
 * 3 bottom-left (of the source image). Edge N joins corner N and corner N+1:
 * 0 top, 1 right, 2 bottom, 3 left.
 */
import { computeUnitSquareToQuadMatrix, type Point, type Quad } from "./geometry";

/** A grab point on the transform box. */
export type TransformHandle =
  | { readonly kind: "corner"; readonly index: number }
  | { readonly kind: "edge"; readonly index: number };

/** Affine coordinate frame: point = origin + a * axisU + b * axisV. */
interface AffineFrame {
  readonly origin: Point;
  readonly axisU: Point;
  readonly axisV: Point;
}

/** Rotation snapping increment when Shift is held. */
export const ROTATION_SNAP_RADIANS = Math.PI / 12;

/** Smallest scale magnitude allowed, so a layer can never collapse to nothing. */
const MIN_SCALE_MAGNITUDE = 0.001;

/**
 * @param quad - Quad to measure.
 * @returns The average of its four corners.
 */
export function computeQuadCentroid(quad: Quad): Point {
  return {
    x: (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4,
    y: (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4,
  };
}

/**
 * @param quad - Quad to read.
 * @param handle - Corner or edge handle.
 * @returns Where the handle sits on the canvas (edge handles sit at the edge midpoint).
 */
export function getHandlePosition(quad: Quad, handle: TransformHandle): Point {
  const startCorner = quad[handle.index]!;
  if (handle.kind === "corner") {
    return startCorner;
  }
  const endCorner = quad[(handle.index + 1) % 4]!;
  return { x: (startCorner.x + endCorner.x) / 2, y: (startCorner.y + endCorner.y) / 2 };
}

/** @returns All eight handles: four corners then four edges. */
export function listTransformHandles(): TransformHandle[] {
  return [0, 1, 2, 3].flatMap((index) => [
    { kind: "corner", index } as const,
    { kind: "edge", index } as const,
  ]);
}

/**
 * Resizes the quad by dragging a handle, in the layer's own (possibly rotated
 * or skewed) axes. Corner handles scale both axes, edge handles one axis.
 *
 * @param startQuad - Quad when the drag began.
 * @param handle - Handle being dragged.
 * @param pointer - Current pointer position in document pixels.
 * @param keepProportions - Scale both axes equally (Shift). Applies to corner handles.
 * @param fromCentre - Scale around the centre instead of the opposite side (Alt).
 * @returns The resized quad.
 */
export function scaleQuadFromHandle(
  startQuad: Quad,
  handle: TransformHandle,
  pointer: Point,
  keepProportions: boolean,
  fromCentre: boolean,
): Quad {
  const frame = createFrameFromQuad(startQuad);
  const handleLocal = toFrameCoordinates(frame, getHandlePosition(startQuad, handle));
  const anchorLocal = fromCentre
    ? toFrameCoordinates(frame, computeQuadCentroid(startQuad))
    : toFrameCoordinates(frame, getOppositeHandlePosition(startQuad, handle));
  const pointerLocal = toFrameCoordinates(frame, pointer);

  // An edge handle only moves along the axis perpendicular to its edge.
  const scalesU = handle.kind === "corner" || handle.index === 1 || handle.index === 3;
  const scalesV = handle.kind === "corner" || handle.index === 0 || handle.index === 2;
  let scaleU = scalesU ? safeRatio(pointerLocal.x - anchorLocal.x, handleLocal.x - anchorLocal.x) : 1;
  let scaleV = scalesV ? safeRatio(pointerLocal.y - anchorLocal.y, handleLocal.y - anchorLocal.y) : 1;

  if (keepProportions && handle.kind === "corner") {
    // Project the pointer onto the anchor→handle diagonal in document space so
    // the result follows the cursor smoothly in any direction.
    const anchorDocument = fromFrameCoordinates(frame, anchorLocal);
    const handleDocument = getHandlePosition(startQuad, handle);
    const diagonal = subtractPoints(handleDocument, anchorDocument);
    const uniformScale = safeRatio(dotProduct(subtractPoints(pointer, anchorDocument), diagonal), dotProduct(diagonal, diagonal));
    scaleU = uniformScale;
    scaleV = uniformScale;
  }

  return mapQuadCorners(startQuad, (corner) => {
    const cornerLocal = toFrameCoordinates(frame, corner);
    return fromFrameCoordinates(frame, {
      x: anchorLocal.x + (cornerLocal.x - anchorLocal.x) * scaleU,
      y: anchorLocal.y + (cornerLocal.y - anchorLocal.y) * scaleV,
    });
  });
}

/**
 * Rotates the quad around its centre by the angle the pointer swept around it.
 * @param startQuad - Quad when the drag began.
 * @param dragStart - Pointer position when the drag began.
 * @param pointer - Current pointer position.
 * @param snapToIncrement - Snap the total angle to 15° steps (Shift).
 * @returns The rotated quad.
 */
export function rotateQuadByDrag(startQuad: Quad, dragStart: Point, pointer: Point, snapToIncrement: boolean): Quad {
  const centre = computeQuadCentroid(startQuad);
  const startAngle = Math.atan2(dragStart.y - centre.y, dragStart.x - centre.x);
  const currentAngle = Math.atan2(pointer.y - centre.y, pointer.x - centre.x);
  let rotationRadians = currentAngle - startAngle;
  if (snapToIncrement) {
    rotationRadians = Math.round(rotationRadians / ROTATION_SNAP_RADIANS) * ROTATION_SNAP_RADIANS;
  }
  return rotateQuad(startQuad, centre, rotationRadians);
}

/**
 * Rotates every corner around a pivot.
 * @param quad - Quad to rotate.
 * @param pivot - Centre of rotation.
 * @param rotationRadians - Clockwise angle on screen (y points down).
 * @returns The rotated quad.
 */
export function rotateQuad(quad: Quad, pivot: Point, rotationRadians: number): Quad {
  const cosine = Math.cos(rotationRadians);
  const sine = Math.sin(rotationRadians);
  return mapQuadCorners(quad, (corner) => {
    const offsetX = corner.x - pivot.x;
    const offsetY = corner.y - pivot.y;
    return { x: pivot.x + offsetX * cosine - offsetY * sine, y: pivot.y + offsetX * sine + offsetY * cosine };
  });
}

/**
 * Skews by sliding one edge along its own direction; the opposite edge stays put.
 * @param startQuad - Quad when the drag began.
 * @param edgeIndex - Edge being dragged (0 top, 1 right, 2 bottom, 3 left).
 * @param dragStart - Pointer position when the drag began.
 * @param pointer - Current pointer position.
 * @returns The skewed quad.
 */
export function skewQuadEdge(startQuad: Quad, edgeIndex: number, dragStart: Point, pointer: Point): Quad {
  const edgeStartIndex = edgeIndex % 4;
  const edgeEndIndex = (edgeIndex + 1) % 4;
  const edgeVector = subtractPoints(startQuad[edgeEndIndex]!, startQuad[edgeStartIndex]!);
  const edgeLengthSquared = dotProduct(edgeVector, edgeVector);
  if (edgeLengthSquared === 0) {
    return startQuad;
  }
  // Keep only the part of the drag that runs parallel to the edge.
  const slideAmount = dotProduct(subtractPoints(pointer, dragStart), edgeVector) / edgeLengthSquared;
  const slide = { x: edgeVector.x * slideAmount, y: edgeVector.y * slideAmount };
  return mapQuadCorners(startQuad, (corner, cornerIndex) =>
    cornerIndex === edgeStartIndex || cornerIndex === edgeEndIndex ? addPoints(corner, slide) : corner,
  );
}

/**
 * Distorts by moving a single corner, or both corners of an edge, freely.
 * Returns the start quad unchanged if the result would fold over itself
 * (non-convex), since that cannot be rendered as a perspective plane.
 * @param startQuad - Quad when the drag began.
 * @param handle - Corner or edge handle being dragged.
 * @param dragStart - Pointer position when the drag began.
 * @param pointer - Current pointer position.
 * @returns The distorted quad, or startQuad when the move is invalid.
 */
export function distortQuad(startQuad: Quad, handle: TransformHandle, dragStart: Point, pointer: Point): Quad {
  const delta = subtractPoints(pointer, dragStart);
  const movedIndices = handle.kind === "corner" ? [handle.index] : [handle.index, (handle.index + 1) % 4];
  const distortedQuad = mapQuadCorners(startQuad, (corner, cornerIndex) =>
    movedIndices.includes(cornerIndex) ? addPoints(corner, delta) : corner,
  );
  return isQuadConvex(distortedQuad) ? distortedQuad : startQuad;
}

/**
 * A quad is drawable as a perspective plane only if it is strictly convex:
 * all four turns go the same way (either winding, so flips are allowed).
 * @param quad - Quad to test.
 * @returns True when convex and non-degenerate.
 */
export function isQuadConvex(quad: Quad): boolean {
  let turnSign = 0;
  for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
    const current = quad[cornerIndex]!;
    const next = quad[(cornerIndex + 1) % 4]!;
    const afterNext = quad[(cornerIndex + 2) % 4]!;
    const crossProduct = (next.x - current.x) * (afterNext.y - next.y) - (next.y - current.y) * (afterNext.x - next.x);
    if (Math.abs(crossProduct) < 1e-9) {
      return false;
    }
    const sign = Math.sign(crossProduct);
    if (turnSign !== 0 && sign !== turnSign) {
      return false;
    }
    turnSign = sign;
  }
  return computeUnitSquareToQuadMatrix(quad) !== null;
}

/** @returns The handle diagonally (corner) or directly (edge) across from the given one. */
function getOppositeHandlePosition(quad: Quad, handle: TransformHandle): Point {
  return getHandlePosition(quad, { kind: handle.kind, index: (handle.index + 2) % 4 });
}

/**
 * Builds an affine frame from the quad's top and left edges. Exact for
 * rectangles and parallelograms; a reasonable approximation for distorted quads.
 */
function createFrameFromQuad(quad: Quad): AffineFrame {
  return { origin: quad[0], axisU: subtractPoints(quad[1], quad[0]), axisV: subtractPoints(quad[3], quad[0]) };
}

/** Expresses a document point in frame coordinates (solves a 2x2 system). */
function toFrameCoordinates(frame: AffineFrame, point: Point): Point {
  const determinant = frame.axisU.x * frame.axisV.y - frame.axisU.y * frame.axisV.x;
  if (Math.abs(determinant) < 1e-12) {
    return { x: 0, y: 0 };
  }
  const offset = subtractPoints(point, frame.origin);
  return {
    x: (offset.x * frame.axisV.y - offset.y * frame.axisV.x) / determinant,
    y: (frame.axisU.x * offset.y - frame.axisU.y * offset.x) / determinant,
  };
}

/** Converts frame coordinates back to document pixels. */
function fromFrameCoordinates(frame: AffineFrame, local: Point): Point {
  return {
    x: frame.origin.x + local.x * frame.axisU.x + local.y * frame.axisV.x,
    y: frame.origin.y + local.x * frame.axisU.y + local.y * frame.axisV.y,
  };
}

/**
 * Divides, keeping the magnitude above MIN_SCALE_MAGNITUDE so a layer can be
 * flipped (negative) but never collapsed to zero.
 */
function safeRatio(numerator: number, denominator: number): number {
  if (Math.abs(denominator) < 1e-12) {
    return 1;
  }
  const ratio = numerator / denominator;
  if (Math.abs(ratio) < MIN_SCALE_MAGNITUDE) {
    return ratio < 0 ? -MIN_SCALE_MAGNITUDE : MIN_SCALE_MAGNITUDE;
  }
  return ratio;
}

/** Applies a function to each corner, producing a new quad. */
function mapQuadCorners(quad: Quad, mapCorner: (corner: Point, cornerIndex: number) => Point): Quad {
  return [mapCorner(quad[0], 0), mapCorner(quad[1], 1), mapCorner(quad[2], 2), mapCorner(quad[3], 3)];
}

function subtractPoints(first: Point, second: Point): Point {
  return { x: first.x - second.x, y: first.y - second.y };
}

function addPoints(first: Point, second: Point): Point {
  return { x: first.x + second.x, y: first.y + second.y };
}

function dotProduct(first: Point, second: Point): number {
  return first.x * second.x + first.y * second.y;
}
