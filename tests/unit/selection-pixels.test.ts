import { describe, expect, it } from "vitest";
import { clearSelectedPixels, copySelectedPixels, findSelectedPixelsRect } from "../../src/document/selection-pixels";
import {
  bridgeSelectionGaps,
  combineSelections,
  mapCanvasMaskToLayer,
  mapSelectionToLayer,
  readSelectionValue,
  type SelectionMask,
} from "../../src/document/selection-mask";
import { cropLayerToSourceRect, mapSourceRectToQuad } from "../../src/document/crop-operations";
import { computeFillCoverage, limitCoverageByMask, type RgbaImage } from "../../src/document/flood-fill";
import { createImageLayer } from "../../src/document/document-model";

/** A 4x2 opaque grey image whose last column is transparent. */
function createTestImage(): RgbaImage {
  const pixels = new Uint8Array(4 * 2 * 4);
  for (let pixelIndex = 0; pixelIndex < 8; pixelIndex += 1) {
    const isTransparentColumn = pixelIndex % 4 === 3;
    pixels.set([100, 150, 200, isTransparentColumn ? 0 : 255], pixelIndex * 4);
  }
  return { width: 4, height: 2, pixels };
}

describe("selection pixel edits", () => {
  // Selects columns 1..3 of row 0 fully and column 1 of row 1 at about half.
  const sourceMask = new Uint8Array([0, 255, 255, 255, 0, 128, 0, 0]);
  const wholeImage = { x: 0, y: 0, width: 4, height: 2 };

  it("finds the selected, non-transparent pixels only", () => {
    expect(findSelectedPixelsRect(createTestImage(), sourceMask, wholeImage)).toEqual({ x: 1, y: 0, width: 2, height: 2 });
    expect(findSelectedPixelsRect(createTestImage(), new Uint8Array(8), wholeImage)).toBeNull();
  });

  it("copies colours with alpha scaled by the selection", () => {
    const copied = copySelectedPixels(createTestImage(), sourceMask, { x: 1, y: 0, width: 2, height: 2 });
    expect([...copied.subarray(0, 4)]).toEqual([100, 150, 200, 255]);
    expect([...copied.subarray(8, 12)]).toEqual([100, 150, 200, 128]);
    // Row 1, column 2 is not selected: left fully transparent.
    expect(copied[15]).toBe(0);
  });

  it("clears by the selection's strength, and copy + clear add back up", () => {
    const image = createTestImage();
    const cleared = clearSelectedPixels(image, sourceMask);
    expect(cleared[1 * 4 + 3]).toBe(0);
    expect(cleared[0 * 4 + 3]).toBe(255);
    expect(cleared[5 * 4 + 3]).toBe(127);
    // Colours are kept, and the original is not changed.
    expect([...cleared.subarray(4, 7)]).toEqual([100, 150, 200]);
    expect(image.pixels[1 * 4 + 3]).toBe(255);
  });
});

describe("selection mapped into a layer", () => {
  it("matches mapping a canvas-sized mask, without building one", () => {
    const layer = createImageLayer({ name: "L", pixelSourceId: "s", sourceWidth: 4, sourceHeight: 4, positionX: 2, positionY: 1 });
    const selection: SelectionMask = { bounds: { x: 3, y: 2, width: 2, height: 2 }, coverage: new Uint8Array([255, 128, 64, 32]) };
    const canvasMask = new Uint8Array(8 * 6);
    canvasMask.set([255, 128], 2 * 8 + 3);
    canvasMask.set([64, 32], 3 * 8 + 3);
    const mapped = mapSelectionToLayer(layer, selection, 8, 6);
    expect(mapped).toEqual(mapCanvasMaskToLayer(layer, canvasMask, 8, 6));
    expect(mapped[1 * 4 + 1]).toBe(255);
    expect(mapped[2 * 4 + 2]).toBe(32);
  });
});

describe("source rectangles on the canvas", () => {
  it("places a sub-rectangle of a scaled layer and crops a layer to it", () => {
    // 4x4 source drawn twice as large at (10, 20).
    const layer = { ...createImageLayer({ name: "L", pixelSourceId: "s", sourceWidth: 4, sourceHeight: 4, positionX: 0, positionY: 0 }) };
    const scaled = {
      ...layer,
      cornerQuad: [{ x: 10, y: 20 }, { x: 18, y: 20 }, { x: 18, y: 28 }, { x: 10, y: 28 }] as typeof layer.cornerQuad,
    };
    const quad = mapSourceRectToQuad(scaled, { x: 1, y: 2, width: 2, height: 1 })!;
    expect(quad[0].x).toBeCloseTo(12);
    expect(quad[0].y).toBeCloseTo(24);
    expect(quad[2].x).toBeCloseTo(16);
    expect(quad[2].y).toBeCloseTo(26);
    const cropped = cropLayerToSourceRect(scaled, { x: 1, y: 2, width: 9, height: 1 })!;
    // Limited to the current crop: never uncovers hidden pixels.
    expect(cropped.sourceCrop).toEqual({ x: 1, y: 2, width: 3, height: 1 });
    expect(cropped.cornerQuad[1].x).toBeCloseTo(18);
    expect(cropLayerToSourceRect(scaled, { x: 5, y: 5, width: 2, height: 2 })).toBeNull();
  });
});

describe("fill coverage limited by a mask", () => {
  it("keeps a feathered fill inside the mask and scales it by soft values", () => {
    const fillMask = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]);
    const coverage = computeFillCoverage(fillMask, 8, { x: 0, y: 0, width: 8, height: 1 }, 2)!;
    limitCoverageByMask(coverage, new Uint8Array([255, 255, 128, 0, 0, 0, 0, 0]), 8);
    expect(coverage.values[0]).toBeCloseTo(1);
    expect(coverage.values[2]).toBeCloseTo(128 / 255);
    expect(coverage.values[3]).toBe(0);
  });
});

describe("close gaps when adding", () => {
  /** A fully selected rectangle. */
  const rectSelection = (x: number, y: number, width: number, height: number): SelectionMask => ({
    bounds: { x, y, width, height },
    coverage: new Uint8Array(width * height).fill(255),
  });
  const valueAt = (selection: SelectionMask | null, pixelX: number, pixelY: number): number => readSelectionValue(selection, pixelX, pixelY);

  it("fills a 1 px gap between the old selection and the added piece, keeping corners square", () => {
    const previous = rectSelection(0, 0, 3, 3);
    const piece = rectSelection(4, 0, 3, 3);
    const combined = combineSelections(previous, piece, "add");
    const bridged = bridgeSelectionGaps(combined, previous, piece, 1, 10, 10)!;
    expect([0, 1, 2].map((pixelY) => valueAt(bridged, 3, pixelY))).toEqual([255, 255, 255]);
    // Beside the ends of the gap: not bridged.
    expect(valueAt(bridged, 3, 3)).toBe(0);
    expect(bridged.bounds).toEqual({ x: 0, y: 0, width: 7, height: 3 });
  });

  it("leaves wider gaps alone unless the limit allows them, and 0 turns it off", () => {
    const previous = rectSelection(0, 0, 2, 2);
    const piece = rectSelection(4, 0, 2, 2);
    const combined = combineSelections(previous, piece, "add");
    expect(bridgeSelectionGaps(combined, previous, piece, 1, 10, 10)).toBe(combined);
    expect(valueAt(bridgeSelectionGaps(combined, previous, piece, 2, 10, 10), 3, 1)).toBe(255);
    const touchingGap = combineSelections(previous, rectSelection(3, 0, 2, 2), "add");
    expect(bridgeSelectionGaps(touchingGap, previous, rectSelection(3, 0, 2, 2), 0, 10, 10)).toBe(touchingGap);
  });

  it("bridges a diagonal gap and never a gap inside the added piece", () => {
    const previous = rectSelection(0, 0, 2, 2);
    const piece = rectSelection(3, 3, 2, 2);
    const bridged = bridgeSelectionGaps(combineSelections(previous, piece, "add"), previous, piece, 1, 10, 10)!;
    expect(valueAt(bridged, 2, 2)).toBe(255);
    // A piece with its own 1 px hole, far from the old selection: the hole stays.
    const holedCoverage = new Uint8Array(9).fill(255);
    holedCoverage[4] = 0;
    const holedPiece: SelectionMask = { bounds: { x: 6, y: 6, width: 3, height: 3 }, coverage: holedCoverage };
    const withHole = bridgeSelectionGaps(combineSelections(previous, holedPiece, "add"), previous, holedPiece, 1, 10, 10)!;
    expect(valueAt(withHole, 7, 7)).toBe(0);
  });
});
