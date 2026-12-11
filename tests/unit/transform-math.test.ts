import { describe, expect, it } from "vitest";
import { createQuadFromRect, type Point, type Quad } from "../../src/document/geometry";
import {
  computeQuadCentroid,
  distortQuad,
  isQuadConvex,
  rotateQuad,
  rotateQuadByDrag,
  scaleQuadFromHandle,
  skewQuadEdge,
} from "../../src/document/transform-math";

const square = createQuadFromRect({ x: 0, y: 0, width: 100, height: 100 });

/** Asserts two quads match corner by corner. */
function expectQuadClose(actual: Quad, expected: readonly Point[]): void {
  actual.forEach((corner, cornerIndex) => {
    expect(corner.x).toBeCloseTo(expected[cornerIndex]!.x, 6);
    expect(corner.y).toBeCloseTo(expected[cornerIndex]!.y, 6);
  });
}

describe("scale", () => {
  it("drags the bottom-right corner with the top-left anchored", () => {
    const scaled = scaleQuadFromHandle(square, { kind: "corner", index: 2 }, { x: 200, y: 50 }, false, false);
    expectQuadClose(scaled, [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 50 }, { x: 0, y: 50 }]);
  });

  it("keeps proportions with Shift", () => {
    const scaled = scaleQuadFromHandle(square, { kind: "corner", index: 2 }, { x: 200, y: 180 }, true, false);
    expectQuadClose(scaled, [{ x: 0, y: 0 }, { x: 190, y: 0 }, { x: 190, y: 190 }, { x: 0, y: 190 }]);
  });

  it("scales from the centre with Alt", () => {
    const scaled = scaleQuadFromHandle(square, { kind: "corner", index: 2 }, { x: 150, y: 150 }, false, true);
    expectQuadClose(scaled, [{ x: -50, y: -50 }, { x: 150, y: -50 }, { x: 150, y: 150 }, { x: -50, y: 150 }]);
  });

  it("moves only one axis from an edge handle", () => {
    const scaled = scaleQuadFromHandle(square, { kind: "edge", index: 1 }, { x: 300, y: 999 }, false, false);
    expectQuadClose(scaled, [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 100 }, { x: 0, y: 100 }]);
  });

  it("scales along the layer's own axes after rotation", () => {
    const rotated = rotateQuad(square, { x: 0, y: 0 }, Math.PI / 2);
    // Rotated 90° clockwise: the right edge (edge 1) now faces down.
    const scaled = scaleQuadFromHandle(rotated, { kind: "edge", index: 1 }, { x: -50, y: 200 }, false, false);
    expectQuadClose(scaled, [{ x: 0, y: 0 }, { x: 0, y: 200 }, { x: -100, y: 200 }, { x: -100, y: 0 }]);
  });

  it("never collapses the layer to zero size", () => {
    const scaled = scaleQuadFromHandle(square, { kind: "corner", index: 2 }, { x: 0, y: 0 }, false, false);
    expect(scaled[2].x).toBeGreaterThan(0);
  });
});

describe("rotate", () => {
  it("rotates around the centre by the swept angle", () => {
    const rotated = rotateQuadByDrag(square, { x: 150, y: 50 }, { x: 50, y: 150 }, false);
    expectQuadClose(rotated, [{ x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 0, y: 0 }]);
    expect(computeQuadCentroid(rotated).x).toBeCloseTo(50, 6);
  });

  it("snaps to 15 degree steps with Shift", () => {
    const centre = { x: 50, y: 50 };
    // About 20 degrees of drag should snap to 15.
    const pointer = { x: 50 + 100 * Math.cos((20 * Math.PI) / 180), y: 50 + 100 * Math.sin((20 * Math.PI) / 180) };
    const rotated = rotateQuadByDrag(square, { x: 150, y: 50 }, pointer, true);
    expectQuadClose(rotated, rotateQuad(square, centre, Math.PI / 12));
  });
});

describe("skew", () => {
  it("slides the top edge horizontally and ignores perpendicular motion", () => {
    const skewed = skewQuadEdge(square, 0, { x: 50, y: 0 }, { x: 80, y: 40 });
    expectQuadClose(skewed, [{ x: 30, y: 0 }, { x: 130, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }]);
  });
});

describe("distort", () => {
  it("moves a single corner freely", () => {
    const distorted = distortQuad(square, { kind: "corner", index: 1 }, { x: 100, y: 0 }, { x: 130, y: 20 });
    expectQuadClose(distorted, [{ x: 0, y: 0 }, { x: 130, y: 20 }, { x: 100, y: 100 }, { x: 0, y: 100 }]);
  });

  it("rejects moves that fold the quad", () => {
    const folded = distortQuad(square, { kind: "corner", index: 1 }, { x: 100, y: 0 }, { x: 20, y: 80 });
    expect(folded).toBe(square);
  });

  it("detects convexity for both windings", () => {
    expect(isQuadConvex(square)).toBe(true);
    expect(isQuadConvex([square[0], square[3], square[2], square[1]])).toBe(true);
  });
});
