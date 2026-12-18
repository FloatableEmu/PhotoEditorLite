import { describe, expect, it } from "vitest";
import { createImageLayer, type ImageLayer } from "../../src/document/document-model";
import type { RgbaImage } from "../../src/document/flood-fill";
import { computeQuickSelectDab, QuickSelectStroke, type QuickSelectSettings, type QuickSelectSource } from "../../src/document/quick-select";
import {
  combineSelections,
  createSelectionFromCanvasMask,
  featherSelection,
  mapLayerMaskToCanvas,
  mapLayerValuesToCanvasWindow,
  readSelectionValue,
} from "../../src/document/selection-mask";

/** Builds an image from rows: "." white, "#" black, "r" red, " " transparent. */
function imageFromRows(rows: readonly string[]): RgbaImage {
  const width = rows[0]!.length;
  const height = rows.length;
  const pixels = new Uint8Array(width * height * 4);
  const colourByCharacter: Record<string, number[]> = {
    ".": [255, 255, 255, 255],
    "#": [0, 0, 0, 255],
    r: [255, 0, 0, 255],
    " ": [0, 0, 0, 0],
  };
  rows.forEach((row, rowIndex) => {
    [...row].forEach((character, columnIndex) => pixels.set(colourByCharacter[character]!, (rowIndex * width + columnIndex) * 4));
  });
  return { width, height, pixels };
}

/** A layer placed at the canvas origin, one source pixel per canvas pixel. */
function layerFor(image: RgbaImage, positionX = 0, positionY = 0): ImageLayer {
  return createImageLayer({ name: "test", pixelSourceId: "s", sourceWidth: image.width, sourceHeight: image.height, positionX, positionY });
}

/** Renders a selection over the canvas as rows of "1" (selected) and "0". */
function selectionToRows(selection: ReturnType<typeof computeQuickSelectDab>, canvasWidth: number, canvasHeight: number): string[] {
  const rows: string[] = [];
  for (let pixelY = 0; pixelY < canvasHeight; pixelY += 1) {
    let row = "";
    for (let pixelX = 0; pixelX < canvasWidth; pixelX += 1) {
      row += readSelectionValue(selection, pixelX, pixelY) > 0 ? "1" : "0";
    }
    rows.push(row);
  }
  return rows;
}

const BASE_SETTINGS: QuickSelectSettings = {
  reachRadiusPx: 100,
  fillOptions: { tolerance: 10, contiguous: false, edgeBlend: 0 },
  includeTransparentPixels: true,
  closeGapsPx: 0,
};

/** Two white areas split by a black wall, with red on the right. */
const SPLIT_ROWS = [
  "...#rrr", //
  "...#rrr",
  "...#rrr",
  "...#rrr",
];

describe("Quick Select", () => {
  it("grows a dab to the edge of the colour under its centre, always contiguously", () => {
    const image = imageFromRows([
      "...#...", //
      "...#...",
      "...#...",
    ]);
    const source: QuickSelectSource = { layer: layerFor(image), layerImage: image, canvasWidth: 7, canvasHeight: 3 };
    // Contiguous is off in the settings, but Quick Select ignores it: the right half stays out.
    const dab = computeQuickSelectDab(source, { x: 1.5, y: 1.5 }, BASE_SETTINGS);
    expect(selectionToRows(dab, 7, 3)).toEqual(["1110000", "1110000", "1110000"]);
  });

  it("stops at the reach circle", () => {
    const image = imageFromRows(["........."]);
    const source: QuickSelectSource = { layer: layerFor(image), layerImage: image, canvasWidth: 9, canvasHeight: 1 };
    const dab = computeQuickSelectDab(source, { x: 4.5, y: 0.5 }, { ...BASE_SETTINGS, reachRadiusPx: 2 });
    expect(selectionToRows(dab, 9, 1)).toEqual(["001111100"]);
  });

  it("returns nothing for a dab off the layer", () => {
    const image = imageFromRows(["..", ".."]);
    const source: QuickSelectSource = { layer: layerFor(image, 4, 4), layerImage: image, canvasWidth: 8, canvasHeight: 8 };
    expect(computeQuickSelectDab(source, { x: 1, y: 1 }, BASE_SETTINGS)).toBeNull();
  });

  it("follows the layer's position on the canvas", () => {
    const image = imageFromRows(SPLIT_ROWS);
    const source: QuickSelectSource = { layer: layerFor(image, 2, 1), layerImage: image, canvasWidth: 10, canvasHeight: 6 };
    const dab = computeQuickSelectDab(source, { x: 7.5, y: 2.5 }, BASE_SETTINGS);
    expect(dab?.bounds).toEqual({ x: 6, y: 1, width: 3, height: 4 });
  });

  it("weights by alpha when transparent pixels are excluded", () => {
    const image = imageFromRows([".. "]);
    image.pixels[4 * 1 + 3] = 128;
    const source: QuickSelectSource = { layer: layerFor(image), layerImage: image, canvasWidth: 3, canvasHeight: 1 };
    const dab = computeQuickSelectDab(source, { x: 0.5, y: 0.5 }, { ...BASE_SETTINGS, fillOptions: { tolerance: 255, contiguous: true, edgeBlend: 0 }, includeTransparentPixels: false });
    expect(readSelectionValue(dab, 0, 0)).toBe(255);
    expect(readSelectionValue(dab, 1, 0)).toBe(128);
    expect(readSelectionValue(dab, 2, 0)).toBe(0);
  });

  it("gathers the colour under each dab, so a stroke across two colours takes both", () => {
    const image = imageFromRows(SPLIT_ROWS);
    const source: QuickSelectSource = { layer: layerFor(image), layerImage: image, canvasWidth: 7, canvasHeight: 4 };
    const stroke = new QuickSelectStroke(source, BASE_SETTINGS);
    expect(stroke.getPiece()).toBeNull();
    expect(stroke.addDab({ x: 1.5, y: 1.5 })).toBe(true);
    expect(stroke.addDab({ x: 1.5, y: 2.5 })).toBe(false); // nothing new
    expect(stroke.addDab({ x: 5.5, y: 1.5 })).toBe(true);
    expect(selectionToRows(stroke.getPiece(), 7, 4)).toEqual(["1110111", "1110111", "1110111", "1110111"]);
  });

  it("closes the seam between two dabs when Close gaps is on", () => {
    const image = imageFromRows(SPLIT_ROWS);
    const source: QuickSelectSource = { layer: layerFor(image), layerImage: image, canvasWidth: 7, canvasHeight: 4 };
    const stroke = new QuickSelectStroke(source, { ...BASE_SETTINGS, closeGapsPx: 1 });
    stroke.addDab({ x: 1.5, y: 1.5 });
    stroke.addDab({ x: 5.5, y: 1.5 });
    expect(selectionToRows(stroke.getPiece(), 7, 4)).toEqual(["1111111", "1111111", "1111111", "1111111"]);
  });
});

describe("selection helpers used by Quick Select", () => {
  it("maps a canvas window the same way as the whole-canvas mapping", () => {
    const image = imageFromRows(SPLIT_ROWS);
    const layer = layerFor(image, 1, 1);
    const sourceMask = new Uint8Array(image.width * image.height).map((_, index) => (index * 37) % 256);
    const whole = mapLayerMaskToCanvas(layer, sourceMask, 9, 6);
    const window = { x: 2, y: 1, width: 4, height: 3 };
    const windowMask = mapLayerValuesToCanvasWindow(layer, (sourceX, sourceY) => sourceMask[sourceY * image.width + sourceX]!, window);
    for (let rowIndex = 0; rowIndex < window.height; rowIndex += 1) {
      for (let columnIndex = 0; columnIndex < window.width; columnIndex += 1) {
        expect(windowMask[rowIndex * window.width + columnIndex]).toBe(whole[(window.y + rowIndex) * 9 + window.x + columnIndex]);
      }
    }
  });

  it("feathers a selection past its box but not past the canvas", () => {
    const mask = new Uint8Array(20 * 20);
    for (let pixelY = 0; pixelY < 6; pixelY += 1) {
      mask.fill(255, pixelY * 20, pixelY * 20 + 6);
    }
    const selection = createSelectionFromCanvasMask(mask, 20, 20)!;
    expect(featherSelection(selection, 0, 20, 20)).toBe(selection);
    const feathered = featherSelection(selection, 4, 20, 20)!;
    expect(feathered.bounds.x).toBe(0);
    expect(feathered.bounds.y).toBe(0);
    expect(feathered.bounds.width).toBeGreaterThan(6);
    expect(readSelectionValue(feathered, 0, 0)).toBeGreaterThan(200);
    expect(readSelectionValue(feathered, 7, 2)).toBeGreaterThan(0);
    expect(readSelectionValue(feathered, 7, 2)).toBeLessThan(128);
  });

  it("combines overlapping soft selections exactly like a per-pixel reference", () => {
    const canvasSize = 12;
    /** Deterministic soft rectangle. */
    const softRect = (left: number, top: number, width: number, height: number, seed: number) => {
      const mask = new Uint8Array(canvasSize * canvasSize);
      for (let pixelY = top; pixelY < top + height; pixelY += 1) {
        for (let pixelX = left; pixelX < left + width; pixelX += 1) {
          mask[pixelY * canvasSize + pixelX] = ((pixelX * 31 + pixelY * 17 + seed) % 255) + 1;
        }
      }
      return { mask, selection: createSelectionFromCanvasMask(mask, canvasSize, canvasSize)! };
    };
    const current = softRect(1, 2, 7, 6, 3);
    const piece = softRect(4, 0, 6, 10, 90);
    const rules = {
      add: Math.max,
      subtract: (currentValue: number, pieceValue: number) => Math.round((currentValue * (255 - pieceValue)) / 255),
      intersect: Math.min,
    } as const;
    for (const [mode, rule] of Object.entries(rules) as [keyof typeof rules, (a: number, b: number) => number][]) {
      const combined = combineSelections(current.selection, piece.selection, mode);
      for (let pixelIndex = 0; pixelIndex < canvasSize * canvasSize; pixelIndex += 1) {
        const expected = rule(current.mask[pixelIndex]!, piece.mask[pixelIndex]!);
        expect(readSelectionValue(combined, pixelIndex % canvasSize, Math.floor(pixelIndex / canvasSize)), `${mode} at ${pixelIndex}`).toBe(expected);
      }
    }
  });
});
