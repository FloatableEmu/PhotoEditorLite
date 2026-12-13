import { describe, expect, it } from "vitest";
import {
  computeDabStrength,
  computeDragRect,
  createEllipsePolygon,
  createRectanglePolygon,
  placeDabsAlongPath,
  rasterizePolygon,
  stampDabs,
} from "../../src/document/selection-shapes";
import { computeFillMask, findNearestMatchingPixel } from "../../src/document/flood-fill";
import { createImageLayer } from "../../src/document/document-model";
import { mapCanvasMaskToLayer } from "../../src/document/selection-mask";
import { createQuadFromRect } from "../../src/document/geometry";

/** Sum of a mask divided by 255: the covered area in pixels. */
const coveredArea = (mask: Uint8Array): number => mask.reduce((total, value) => total + value, 0) / 255;

describe("drag rectangles", () => {
  it("normalises any drag direction and supports square and from-centre", () => {
    expect(computeDragRect({ x: 10, y: 10 }, { x: 4, y: 6 }, false, false)).toEqual({ x: 4, y: 6, width: 6, height: 4 });
    expect(computeDragRect({ x: 0, y: 0 }, { x: 6, y: 2 }, true, false)).toEqual({ x: 0, y: 0, width: 6, height: 6 });
    expect(computeDragRect({ x: 10, y: 10 }, { x: 13, y: 12 }, false, true)).toEqual({ x: 7, y: 8, width: 6, height: 4 });
  });
});

describe("polygon rasterizer", () => {
  it("fills a pixel-aligned rectangle exactly", () => {
    const mask = rasterizePolygon(createRectanglePolygon({ x: 2, y: 1, width: 3, height: 2 }), 8, 5);
    expect(coveredArea(mask)).toBe(6);
    expect(mask[1 * 8 + 2]).toBe(255);
    expect(mask[1 * 8 + 5]).toBe(0);
  });

  it("anti-aliases a half-pixel edge", () => {
    const mask = rasterizePolygon(
      [
        { x: 0, y: 0 },
        { x: 2.5, y: 0 },
        { x: 2.5, y: 1 },
        { x: 0, y: 1 },
      ],
      4,
      1,
    );
    expect([...mask]).toEqual([255, 255, 128, 0]);
  });

  it("covers an ellipse with about pi r squared pixels and clips to the canvas", () => {
    const mask = rasterizePolygon(createEllipsePolygon({ x: 0, y: 0, width: 40, height: 40 }), 40, 40);
    expect(Math.abs(coveredArea(mask) - Math.PI * 400)).toBeLessThan(8);
    const clipped = rasterizePolygon(createRectanglePolygon({ x: -5, y: -5, width: 10, height: 10 }), 8, 8);
    expect(coveredArea(clipped)).toBe(25);
  });

  it("leaves the crossed loop of a self-crossing lasso out (even-odd)", () => {
    const bowTie = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
    ];
    const mask = rasterizePolygon(bowTie, 10, 10);
    expect(mask[5 * 10 + 1]).toBe(255);
    expect(mask[1 * 10 + 5]).toBe(0);
  });
});

describe("brush dabs", () => {
  it("spaces dabs evenly along a path", () => {
    const dabs = placeDabsAlongPath(
      [
        { x: 0, y: 0 },
        { x: 3, y: 0 },
        { x: 10, y: 0 },
      ],
      2.5,
    );
    expect(dabs.map((dab) => dab.x)).toEqual([0, 2.5, 5, 7.5, 10]);
  });

  it("is solid inside, soft at the rim, and hardness moves the soft part", () => {
    expect(computeDabStrength(0, 10, 1)).toBe(1);
    expect(computeDabStrength(9.4, 10, 1)).toBe(1);
    expect(computeDabStrength(11, 10, 1)).toBe(0);
    const softMiddle = computeDabStrength(5, 10, 0);
    expect(softMiddle).toBeGreaterThan(0.2);
    expect(softMiddle).toBeLessThan(0.8);
  });

  it("stamps without building up past full strength", () => {
    const mask = new Uint8Array(20 * 20);
    const touched = stampDabs(mask, 20, 20, [{ x: 10, y: 10 }, { x: 10.5, y: 10 }], 6, 1);
    expect(mask[10 * 20 + 10]).toBe(255);
    expect(Math.max(...mask)).toBe(255);
    expect(touched).not.toBeNull();
    expect(mask[0]).toBe(0);
  });
});

describe("colour limit inside a shape", () => {
  /** A 6x1 image: white, white, black, white, white, white. */
  const image = { width: 6, height: 1, pixels: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]) };
  const region = { x: 0, y: 0, width: 6, height: 1 };
  const white = { red: 255, green: 255, blue: 255, alpha: 255 };
  const options = { tolerance: 0, contiguous: true, edgeBlend: 0 };

  it("floods only inside the allowed area and scales by it", () => {
    const allowed = new Uint8Array([255, 255, 255, 255, 128, 0]);
    const mask = computeFillMask(image, region, { x: 3, y: 0 }, options, { allowedMask: allowed, targetColor: white });
    expect([...mask]).toEqual([0, 0, 0, 255, 128, 0]);
  });

  it("finds the matching allowed pixel nearest the start point", () => {
    const allowed = new Uint8Array([0, 0, 255, 255, 255, 0]);
    expect(findNearestMatchingPixel(image, region, allowed, white, 0, { x: 0, y: 0 })).toEqual({ x: 3, y: 0 });
    expect(findNearestMatchingPixel(image, region, new Uint8Array(6), white, 0, { x: 0, y: 0 })).toBeNull();
  });

  it("maps a canvas mask into a scaled layer's pixels", () => {
    const layer = {
      ...createImageLayer({ name: "a", pixelSourceId: "s", sourceWidth: 2, sourceHeight: 2, positionX: 0, positionY: 0 }),
      cornerQuad: createQuadFromRect({ x: 0, y: 0, width: 4, height: 4 }),
    };
    const canvasMask = new Uint8Array(16);
    canvasMask[0 * 4 + 2] = 255;
    canvasMask[3 * 4 + 1] = 90;
    expect([...mapCanvasMaskToLayer(layer, canvasMask, 4, 4)]).toEqual([0, 0, 90, 0]);
    canvasMask[1 * 4 + 3] = 200;
    canvasMask[3 * 4 + 1] = 0;
    canvasMask[1 * 4 + 1] = 77;
    expect([...mapCanvasMaskToLayer(layer, canvasMask, 4, 4)]).toEqual([77, 200, 0, 0]);
  });
});
