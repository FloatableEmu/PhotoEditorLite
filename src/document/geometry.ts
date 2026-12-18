/**
 * Geometry primitives shared by the document model, renderer and hit testing.
 *
 * Every layer is placed on the canvas by a four-corner quad. Move, resize,
 * rotate and skew produce parallelograms (affine), distort produces arbitrary
 * convex quads (projective). Both are handled by a single 3x3 homography that
 * maps the unit square (source image space, 0..1) onto the quad (document
 * pixel space), so there is exactly one transform code path.
 */

/** A 2D point in document pixel space unless stated otherwise. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Axis-aligned rectangle. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Four corners in source order: top-left, top-right, bottom-right, bottom-left.
 * Corner N is where source corner N lands on the canvas.
 */
export type Quad = readonly [Point, Point, Point, Point];

/** Row-major 3x3 matrix: [m00, m01, m02, m10, m11, m12, m20, m21, m22]. */
export type Matrix3 = readonly [number, number, number, number, number, number, number, number, number];

/** Determinants smaller than this are treated as a collapsed (non-invertible) quad. */
const DEGENERATE_EPSILON = 1e-10;

/**
 * Builds a quad covering an axis-aligned rectangle.
 * @param rect - Rectangle in document pixels.
 * @returns Quad with corners ordered top-left, top-right, bottom-right, bottom-left.
 */
export function createQuadFromRect(rect: Rect): Quad {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  return [
    { x: rect.x, y: rect.y },
    { x: right, y: rect.y },
    { x: right, y: bottom },
    { x: rect.x, y: bottom },
  ];
}

/**
 * Moves every corner of a quad by the same offset.
 * @param quad - Quad to move.
 * @param deltaX - Horizontal offset in document pixels.
 * @param deltaY - Vertical offset in document pixels.
 * @returns A new translated quad.
 */
export function translateQuad(quad: Quad, deltaX: number, deltaY: number): Quad {
  return quad.map((corner) => ({ x: corner.x + deltaX, y: corner.y + deltaY })) as unknown as Quad;
}

/**
 * Computes the smallest axis-aligned rectangle containing a quad.
 * @param quad - Quad to measure.
 * @returns Bounding rectangle.
 */
export function getQuadBounds(quad: Quad): Rect {
  const xValues = quad.map((corner) => corner.x);
  const yValues = quad.map((corner) => corner.y);
  const minX = Math.min(...xValues);
  const minY = Math.min(...yValues);
  return { x: minX, y: minY, width: Math.max(...xValues) - minX, height: Math.max(...yValues) - minY };
}

/**
 * Computes the homography that maps the unit square onto a quad
 * (Heckbert, "Fundamentals of Texture Mapping", 1989).
 *
 * (0,0) -> quad[0], (1,0) -> quad[1], (1,1) -> quad[2], (0,1) -> quad[3].
 * Parallelograms yield an affine matrix (bottom row 0,0,1); anything else
 * yields a projective matrix.
 *
 * @param quad - Destination quad in document pixels.
 * @returns Row-major homography, or null when the quad is degenerate.
 */
export function computeUnitSquareToQuadMatrix(quad: Quad): Matrix3 | null {
  const [topLeft, topRight, bottomRight, bottomLeft] = quad;
  const sumX = topLeft.x - topRight.x + bottomRight.x - bottomLeft.x;
  const sumY = topLeft.y - topRight.y + bottomRight.y - bottomLeft.y;

  let projectiveX = 0;
  let projectiveY = 0;
  if (Math.abs(sumX) > DEGENERATE_EPSILON || Math.abs(sumY) > DEGENERATE_EPSILON) {
    // Not a parallelogram: solve for the perspective terms.
    const edgeX1 = topRight.x - bottomRight.x;
    const edgeX2 = bottomLeft.x - bottomRight.x;
    const edgeY1 = topRight.y - bottomRight.y;
    const edgeY2 = bottomLeft.y - bottomRight.y;
    const denominator = edgeX1 * edgeY2 - edgeX2 * edgeY1;
    if (Math.abs(denominator) < DEGENERATE_EPSILON) {
      return null;
    }
    projectiveX = (sumX * edgeY2 - edgeX2 * sumY) / denominator;
    projectiveY = (edgeX1 * sumY - sumX * edgeY1) / denominator;
  }

  const matrix: Matrix3 = [
    topRight.x - topLeft.x + projectiveX * topRight.x,
    bottomLeft.x - topLeft.x + projectiveY * bottomLeft.x,
    topLeft.x,
    topRight.y - topLeft.y + projectiveX * topRight.y,
    bottomLeft.y - topLeft.y + projectiveY * bottomLeft.y,
    topLeft.y,
    projectiveX,
    projectiveY,
    1,
  ];
  return Math.abs(computeDeterminant(matrix)) < DEGENERATE_EPSILON ? null : matrix;
}

/**
 * Determinant of a row-major 3x3 matrix.
 * @param matrix - Matrix to evaluate.
 * @returns The determinant.
 */
export function computeDeterminant(matrix: Matrix3): number {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = matrix;
  return m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20);
}

/**
 * Inverts a row-major 3x3 matrix using the adjugate.
 * @param matrix - Matrix to invert.
 * @returns The inverse, or null when the matrix is singular.
 */
export function invertMatrix3(matrix: Matrix3): Matrix3 | null {
  const determinant = computeDeterminant(matrix);
  if (Math.abs(determinant) < DEGENERATE_EPSILON) {
    return null;
  }
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = matrix;
  const inverseDeterminant = 1 / determinant;
  return [
    (m11 * m22 - m12 * m21) * inverseDeterminant,
    (m02 * m21 - m01 * m22) * inverseDeterminant,
    (m01 * m12 - m02 * m11) * inverseDeterminant,
    (m12 * m20 - m10 * m22) * inverseDeterminant,
    (m00 * m22 - m02 * m20) * inverseDeterminant,
    (m02 * m10 - m00 * m12) * inverseDeterminant,
    (m10 * m21 - m11 * m20) * inverseDeterminant,
    (m01 * m20 - m00 * m21) * inverseDeterminant,
    (m00 * m11 - m01 * m10) * inverseDeterminant,
  ];
}

/**
 * Applies a homography to a point, including the perspective divide.
 * @param matrix - Row-major homography.
 * @param point - Point to map.
 * @returns The mapped point, or null when it maps to infinity.
 */
export function applyMatrixToPoint(matrix: Matrix3, point: Point): Point | null {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = matrix;
  const homogeneousW = m20 * point.x + m21 * point.y + m22;
  if (Math.abs(homogeneousW) < DEGENERATE_EPSILON) {
    return null;
  }
  return {
    x: (m00 * point.x + m01 * point.y + m02) / homogeneousW,
    y: (m10 * point.x + m11 * point.y + m12) / homogeneousW,
  };
}

/**
 * Maps a document point back into the layer's unit square.
 * Values in 0..1 on both axes mean the point lies on the layer.
 * @param quad - Layer placement quad.
 * @param documentPoint - Point in document pixels.
 * @returns Unit-square coordinates, or null for a degenerate quad.
 */
export function mapDocumentPointToUnitSquare(quad: Quad, documentPoint: Point): Point | null {
  const squareToQuad = computeUnitSquareToQuadMatrix(quad);
  const quadToSquare = squareToQuad ? invertMatrix3(squareToQuad) : null;
  return quadToSquare ? applyMatrixToPoint(quadToSquare, documentPoint) : null;
}

/**
 * Tests whether a document point lies inside a layer quad.
 * @param quad - Layer placement quad.
 * @param documentPoint - Point in document pixels.
 * @returns True when the point is inside (edges inclusive).
 */
export function isPointInsideQuad(quad: Quad, documentPoint: Point): boolean {
  const unitPoint = mapDocumentPointToUnitSquare(quad, documentPoint);
  return unitPoint !== null && unitPoint.x >= 0 && unitPoint.x <= 1 && unitPoint.y >= 0 && unitPoint.y <= 1;
}

/** @returns The rectangle grown by a margin on every side. */
export function expandRect(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2, height: rect.height + margin * 2 };
}

/** @returns The smallest rectangle holding both. */
export function unionRect(first: Rect, second: Rect): Rect {
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** @returns The overlap of two rectangles, or null when they do not overlap. */
export function intersectRect(first: Rect, second: Rect): Rect | null {
  const left = Math.max(first.x, second.x);
  const top = Math.max(first.y, second.y);
  const right = Math.min(first.x + first.width, second.x + second.width);
  const bottom = Math.min(first.y + first.height, second.y + second.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}
