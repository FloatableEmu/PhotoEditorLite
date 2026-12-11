import { describe, expect, it } from "vitest";
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  createQuadFromRect,
  isPointInsideQuad,
  mapDocumentPointToUnitSquare,
  type Quad,
} from "../../src/document/geometry";

/** Asserts that the homography sends each unit corner to the matching quad corner. */
function expectCornersMapped(quad: Quad): void {
  const matrix = computeUnitSquareToQuadMatrix(quad);
  expect(matrix).not.toBeNull();
  const unitCorners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  unitCorners.forEach((unitCorner, cornerIndex) => {
    const mapped = applyMatrixToPoint(matrix!, unitCorner)!;
    expect(mapped.x).toBeCloseTo(quad[cornerIndex]!.x, 6);
    expect(mapped.y).toBeCloseTo(quad[cornerIndex]!.y, 6);
  });
}

describe("unit square to quad homography", () => {
  it("maps an axis-aligned rectangle (affine path)", () => {
    expectCornersMapped(createQuadFromRect({ x: 10, y: 20, width: 300, height: 150 }));
  });

  it("maps a rotated/skewed parallelogram (affine path)", () => {
    expectCornersMapped([{ x: 50, y: 0 }, { x: 150, y: 40 }, { x: 110, y: 140 }, { x: 10, y: 100 }]);
  });

  it("maps an arbitrary convex quad (projective / distort path)", () => {
    expectCornersMapped([{ x: 0, y: 0 }, { x: 200, y: 30 }, { x: 180, y: 220 }, { x: 20, y: 160 }]);
  });

  it("rejects a collapsed quad", () => {
    const collapsed: Quad = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, { x: 30, y: 0 }];
    expect(computeUnitSquareToQuadMatrix(collapsed)).toBeNull();
  });
});

describe("hit testing", () => {
  const distortedQuad: Quad = [{ x: 0, y: 0 }, { x: 200, y: 30 }, { x: 180, y: 220 }, { x: 20, y: 160 }];

  it("finds points inside and outside a distorted quad", () => {
    expect(isPointInsideQuad(distortedQuad, { x: 100, y: 100 })).toBe(true);
    expect(isPointInsideQuad(distortedQuad, { x: 195, y: 5 })).toBe(false);
    expect(isPointInsideQuad(distortedQuad, { x: -1, y: 50 })).toBe(false);
  });

  it("round-trips a point through the inverse mapping", () => {
    const unitPoint = mapDocumentPointToUnitSquare(distortedQuad, { x: 100, y: 100 })!;
    const matrix = computeUnitSquareToQuadMatrix(distortedQuad)!;
    const documentPoint = applyMatrixToPoint(matrix, unitPoint)!;
    expect(documentPoint.x).toBeCloseTo(100, 6);
    expect(documentPoint.y).toBeCloseTo(100, 6);
  });
});
