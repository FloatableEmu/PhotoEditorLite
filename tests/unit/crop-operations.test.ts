import { describe, expect, it } from "vitest";
import { createEmptyDocument, createImageLayer } from "../../src/document/document-model";
import { addLayerOnTop } from "../../src/document/layer-operations";
import { rotateQuad } from "../../src/document/transform-math";
import {
  applyLayerCrop,
  cropCanvasToRect,
  cropLayerFromHandle,
  resizeCanvasCropRect,
  roundCanvasRect,
} from "../../src/document/crop-operations";

const makeLayer = () =>
  createImageLayer({ name: "photo", pixelSourceId: "source", sourceWidth: 100, sourceHeight: 50, positionX: 10, positionY: 20 });

describe("canvas crop", () => {
  it("resizes the canvas and shifts layers so their pixels stay put on screen", () => {
    const layer = makeLayer();
    const document = addLayerOnTop(createEmptyDocument(200, 200), layer);
    const cropped = cropCanvasToRect(document, { x: 10, y: 20, width: 100, height: 50 });
    expect([cropped.widthPx, cropped.heightPx]).toEqual([100, 50]);
    expect(cropped.layers[0]!.cornerQuad[0]).toEqual({ x: 0, y: 0 });
    // Non-destructive: the layer keeps its full source.
    expect(cropped.layers[0]!.sourceCrop).toEqual(layer.sourceCrop);
  });

  it("can grow the canvas beyond its bounds", () => {
    const cropped = cropCanvasToRect(createEmptyDocument(100, 100), { x: -50, y: 0, width: 200, height: 100 });
    expect([cropped.widthPx, cropped.heightPx]).toEqual([200, 100]);
  });

  it("returns the same document when nothing changes", () => {
    const document = createEmptyDocument(100, 100);
    expect(cropCanvasToRect(document, { x: 0, y: 0, width: 100, height: 100 })).toBe(document);
  });

  it("normalises flipped rectangles and enforces a 1px minimum", () => {
    expect(roundCanvasRect({ x: 50.4, y: 40, width: -20.2, height: 0 })).toEqual({ x: 30, y: 40, width: 20, height: 1 });
  });

  it("moves only the sides a handle owns", () => {
    const start = { x: 0, y: 0, width: 100, height: 100 };
    expect(resizeCanvasCropRect(start, { kind: "edge", index: 1 }, { x: 70, y: 999 })).toEqual({ x: 0, y: 0, width: 70, height: 100 });
    expect(resizeCanvasCropRect(start, { kind: "corner", index: 0 }, { x: 10, y: 20 })).toEqual({ x: 10, y: 20, width: 90, height: 80 });
  });
});

describe("layer crop", () => {
  it("trims the right edge in source pixels and moves the quad edge with it", () => {
    const layer = makeLayer();
    const result = cropLayerFromHandle(layer, { kind: "edge", index: 1 }, { x: 70.4, y: 999 })!;
    expect(result.sourceCrop).toEqual({ x: 0, y: 0, width: 60, height: 50 });
    expect(result.cornerQuad[1].x).toBeCloseTo(70, 6);
    expect(result.cornerQuad[0]).toEqual({ x: 10, y: 20 });
  });

  it("restores cropped pixels when dragged back out, but never past the source", () => {
    const layer = makeLayer();
    const trimmed = { ...layer, ...cropLayerFromHandle(layer, { kind: "edge", index: 3 }, { x: 40, y: 0 })! };
    expect(trimmed.sourceCrop.x).toBe(30);
    const restored = cropLayerFromHandle(trimmed, { kind: "edge", index: 3 }, { x: -500, y: 0 })!;
    expect(restored.sourceCrop).toEqual({ x: 0, y: 0, width: 100, height: 50 });
    expect(restored.cornerQuad[0].x).toBeCloseTo(10, 6);
  });

  it("follows the layer's rotation", () => {
    const layer = makeLayer();
    // Rotate 90° clockwise about the layer's top-left corner: source x now runs down the screen.
    const rotated = { ...layer, cornerQuad: rotateQuad(layer.cornerQuad, { x: 10, y: 20 }, Math.PI / 2) };
    const result = cropLayerFromHandle(rotated, { kind: "edge", index: 1 }, { x: 0, y: 20 + 25 })!;
    expect(result.sourceCrop.width).toBe(25);
    expect(result.cornerQuad[1].x).toBeCloseTo(10, 6);
    expect(result.cornerQuad[1].y).toBeCloseTo(45, 6);
  });

  it("keeps at least one source pixel", () => {
    const layer = makeLayer();
    const result = cropLayerFromHandle(layer, { kind: "edge", index: 1 }, { x: -999, y: 0 })!;
    expect(result.sourceCrop.width).toBe(1);
  });

  it("applies to the right layer only", () => {
    const first = makeLayer();
    const second = makeLayer();
    const document = addLayerOnTop(addLayerOnTop(createEmptyDocument(), first), second);
    const result = cropLayerFromHandle(second, { kind: "edge", index: 2 }, { x: 0, y: 30 })!;
    const updated = applyLayerCrop(document, second.id, result);
    expect(updated.layers[0]!.sourceCrop.height).toBe(50);
    expect(updated.layers[1]!.sourceCrop.height).toBe(10);
  });
});
