import { describe, expect, it } from "vitest";
import { createEmptyDocument, createImageLayer } from "../../src/document/document-model";
import { cropCanvasToRect } from "../../src/document/crop-operations";
import { createQuadFromRect } from "../../src/document/geometry";
import {
  combineSelections,
  createFullCanvasSelection,
  createSelectionFromCanvasMask,
  createSelectionFromCoverage,
  FULLY_SELECTED,
  invertSelection,
  limitMaskByAlpha,
  mapLayerMaskToCanvas,
  readSelectionValue,
  resolveCombineMode,
  translateAndClipSelection,
  type SelectionMask,
} from "../../src/document/selection-mask";

/** A canvas-sized mask with one rectangle set to a value. */
function createRectMask(canvasWidth: number, canvasHeight: number, rect: { x: number; y: number; width: number; height: number }, value = FULLY_SELECTED): Uint8Array {
  const mask = new Uint8Array(canvasWidth * canvasHeight);
  for (let pixelY = rect.y; pixelY < rect.y + rect.height; pixelY += 1) {
    mask.fill(value, pixelY * canvasWidth + rect.x, pixelY * canvasWidth + rect.x + rect.width);
  }
  return mask;
}

/** A 10x10 canvas selection of one rectangle. */
function selectRect(x: number, y: number, width: number, height: number, value = FULLY_SELECTED): SelectionMask {
  return createSelectionFromCanvasMask(createRectMask(10, 10, { x, y, width, height }, value), 10, 10)!;
}

describe("selection masks", () => {
  it("trims a canvas mask to its selected box and reads values back", () => {
    const selection = selectRect(2, 3, 4, 2);
    expect(selection.bounds).toEqual({ x: 2, y: 3, width: 4, height: 2 });
    expect(selection.coverage.length).toBe(8);
    expect(readSelectionValue(selection, 2, 3)).toBe(255);
    expect(readSelectionValue(selection, 1, 3)).toBe(0);
    expect(readSelectionValue(null, 2, 3)).toBe(0);
    expect(createSelectionFromCanvasMask(new Uint8Array(100), 10, 10)).toBeNull();
  });

  it("picks the combine mode from Shift and Alt", () => {
    expect(resolveCombineMode("replace", false, false)).toBe("replace");
    expect(resolveCombineMode("replace", true, false)).toBe("add");
    expect(resolveCombineMode("add", false, true)).toBe("subtract");
    expect(resolveCombineMode("replace", true, true)).toBe("intersect");
  });

  it("adds, subtracts and intersects", () => {
    const left = selectRect(0, 0, 4, 4);
    const right = selectRect(2, 0, 4, 4);
    const added = combineSelections(left, right, "add")!;
    expect(added.bounds).toEqual({ x: 0, y: 0, width: 6, height: 4 });
    const subtracted = combineSelections(left, right, "subtract")!;
    expect(subtracted.bounds).toEqual({ x: 0, y: 0, width: 2, height: 4 });
    const intersected = combineSelections(left, right, "intersect")!;
    expect(intersected.bounds).toEqual({ x: 2, y: 0, width: 2, height: 4 });
    expect(combineSelections(left, selectRect(6, 6, 2, 2), "intersect")).toBeNull();
    expect(combineSelections(left, right, "replace")).toBe(right);
    expect(combineSelections(null, right, "add")).toBe(right);
    expect(combineSelections(left, null, "subtract")).toBe(left);
    expect(combineSelections(null, right, "subtract")).toBeNull();
  });

  it("subtracts a soft piece partly", () => {
    const softened = combineSelections(selectRect(0, 0, 2, 2), selectRect(0, 0, 2, 2, 128), "subtract")!;
    expect(readSelectionValue(softened, 0, 0)).toBe(127);
  });

  it("inverts, with an optional per-pixel cap", () => {
    const inverted = invertSelection(selectRect(0, 0, 10, 5), 10, 10)!;
    expect(inverted.bounds).toEqual({ x: 0, y: 5, width: 10, height: 5 });
    expect(invertSelection(null, 10, 10)!.bounds).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    const cap = createRectMask(10, 10, { x: 0, y: 0, width: 3, height: 10 }, 100);
    const capped = invertSelection(null, 10, 10, cap)!;
    expect(capped.bounds).toEqual({ x: 0, y: 0, width: 3, height: 10 });
    expect(readSelectionValue(capped, 1, 1)).toBe(100);
    expect(invertSelection(createFullCanvasSelection(10, 10), 10, 10)).toBeNull();
  });

  it("moves with a canvas crop and is cut at the new edges", () => {
    const moved = translateAndClipSelection(selectRect(2, 2, 6, 6), -4, -4, 5, 5)!;
    expect(moved.bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });
    expect(translateAndClipSelection(selectRect(0, 0, 2, 2), 20, 0, 10, 10)).toBeNull();
    const document = { ...createEmptyDocument(10, 10), selection: selectRect(2, 2, 6, 6) };
    const cropped = cropCanvasToRect(document, { x: 4, y: 4, width: 5, height: 5 });
    expect(cropped.selection!.bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });
  });

  it("turns feathered coverage into bytes", () => {
    const selection = createSelectionFromCoverage({ box: { x: 1, y: 1, width: 3, height: 1 }, values: new Float32Array([0, 0.5, 1]) })!;
    expect(selection.bounds).toEqual({ x: 2, y: 1, width: 2, height: 1 });
    expect([...selection.coverage]).toEqual([128, 255]);
  });

  it("scales a mask by alpha", () => {
    const mask = new Uint8Array([255, 255, 255]);
    limitMaskByAlpha(mask, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 128]));
    expect([...mask]).toEqual([255, 0, 128]);
  });

  it("projects a layer mask through its placement onto the canvas", () => {
    // A 2x2 layer scaled up 2x and placed at (1, 1): each source pixel covers 2x2 canvas pixels.
    const layer = {
      ...createImageLayer({ name: "a", pixelSourceId: "s", sourceWidth: 2, sourceHeight: 2, positionX: 0, positionY: 0 }),
      cornerQuad: createQuadFromRect({ x: 1, y: 1, width: 4, height: 4 }),
    };
    const canvasMask = mapLayerMaskToCanvas(layer, new Uint8Array([255, 0, 0, 77]), 6, 6);
    const valueAt = (pixelX: number, pixelY: number): number => canvasMask[pixelY * 6 + pixelX]!;
    expect([valueAt(1, 1), valueAt(2, 2), valueAt(3, 1), valueAt(4, 4), valueAt(0, 0), valueAt(5, 5)]).toEqual([255, 255, 0, 77, 0, 0]);
  });
});
