import { describe, expect, it } from "vitest";
import { DabSpacer, LayerStroke, snapDrawCentre, type StrokeSettings } from "../../src/document/brush-stroke";
import { placeDabsAlongPath } from "../../src/document/selection-shapes";
import { createImageLayer, type ImageLayer } from "../../src/document/document-model";
import type { RgbaImage } from "../../src/document/flood-fill";
import type { SelectionMask } from "../../src/document/selection-mask";

const RED = { red: 255, green: 0, blue: 0, alpha: 255 };

/** A size x size layer at the canvas origin, unscaled. */
function createLayer(size: number): ImageLayer {
  return createImageLayer({ name: "L", pixelSourceId: "s", sourceWidth: size, sourceHeight: size, positionX: 0, positionY: 0 });
}

/** A size x size image filled with one RGBA value. */
function createImage(size: number, rgba: readonly number[]): RgbaImage {
  const pixels = new Uint8Array(size * size * 4);
  for (let pixelIndex = 0; pixelIndex < size * size; pixelIndex += 1) {
    pixels.set(rgba, pixelIndex * 4);
  }
  return { width: size, height: size, pixels };
}

/** Settings with overrides. */
function settingsWith(overrides: Partial<StrokeSettings>): StrokeSettings {
  return { kind: "paint", diameterPx: 1, hardness: 1, opacity: 1, flow: 1, spacingPx: 1, color: RED, ...overrides };
}

/** Composes the whole image and returns the RGBA of one pixel as a string. */
function pixelAfterStroke(stroke: LayerStroke, size: number, pixelX: number, pixelY: number): string {
  const composed = stroke.composeRect({ x: 0, y: 0, width: size, height: size });
  return [...composed.subarray((pixelY * size + pixelX) * 4, (pixelY * size + pixelX) * 4 + 4)].join(",");
}

describe("dab spacing", () => {
  it("gives the same dabs one point at a time as for the whole path", () => {
    const path = [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 3, y: 4 }];
    const spacer = new DabSpacer(1.5);
    const incremental = path.flatMap((point) => spacer.addPoint(point));
    expect(incremental).toEqual(placeDabsAlongPath(path, 1.5));
    expect(incremental).toHaveLength(5);
  });

  it("snaps Draw dabs to pixel centres (odd sizes) or corners (even sizes)", () => {
    expect(snapDrawCentre({ x: 3.4, y: 3.9 }, 1)).toEqual({ x: 3.5, y: 3.5 });
    expect(snapDrawCentre({ x: 3.4, y: 3.6 }, 2)).toEqual({ x: 3, y: 4 });
  });
});

describe("layer strokes", () => {
  it("Draw at size 1 colours exactly one pixel, fully", () => {
    const stroke = new LayerStroke(createLayer(8), createImage(8, [0, 0, 0, 0]), settingsWith({ kind: "draw" }), null, 8, 8);
    stroke.stampDabs([{ x: 3.4, y: 3.9 }]);
    expect(pixelAfterStroke(stroke, 8, 3, 3)).toBe("255,0,0,255");
    expect(pixelAfterStroke(stroke, 8, 4, 3)).toBe("0,0,0,0");
    expect(stroke.getChangedRect()).not.toBeNull();
  });

  it("opacity caps a stroke and flow builds up where dabs overlap", () => {
    const halfOpacity = new LayerStroke(createLayer(8), createImage(8, [255, 255, 255, 255]), settingsWith({ diameterPx: 3, opacity: 0.5 }), null, 8, 8);
    halfOpacity.stampDabs([{ x: 4, y: 4 }, { x: 4, y: 4 }, { x: 4, y: 4 }]);
    expect(pixelAfterStroke(halfOpacity, 8, 3, 3)).toBe("255,128,128,255");
    const halfFlow = new LayerStroke(createLayer(8), createImage(8, [0, 0, 0, 0]), settingsWith({ diameterPx: 3, flow: 0.5 }), null, 8, 8);
    halfFlow.stampDabs([{ x: 4, y: 4 }]);
    expect(pixelAfterStroke(halfFlow, 8, 3, 3)).toBe("255,0,0,128");
    halfFlow.stampDabs([{ x: 4, y: 4 }]);
    expect(pixelAfterStroke(halfFlow, 8, 3, 3)).toBe("255,0,0,191");
  });

  it("erases alpha and keeps colour; a soft brush fades towards its rim", () => {
    const stroke = new LayerStroke(createLayer(16), createImage(16, [10, 20, 30, 255]), settingsWith({ kind: "erase", diameterPx: 10, hardness: 0 }), null, 16, 16);
    stroke.stampDabs([{ x: 8, y: 8 }]);
    const centreAlpha = Number(pixelAfterStroke(stroke, 16, 7, 7).split(",")[3]);
    const rimAlpha = Number(pixelAfterStroke(stroke, 16, 4, 7).split(",")[3]);
    expect(pixelAfterStroke(stroke, 16, 7, 7).startsWith("10,20,30,")).toBe(true);
    expect(centreAlpha).toBeLessThan(rimAlpha);
    expect(pixelAfterStroke(stroke, 16, 0, 0)).toBe("10,20,30,255");
  });

  it("paints only inside the selection and inside the layer's crop window", () => {
    const selection: SelectionMask = { bounds: { x: 0, y: 0, width: 4, height: 8 }, coverage: new Uint8Array(32).fill(255) };
    const selected = new LayerStroke(createLayer(8), createImage(8, [0, 0, 0, 0]), settingsWith({ diameterPx: 6 }), selection, 8, 8);
    selected.stampDabs([{ x: 4, y: 4 }]);
    expect(pixelAfterStroke(selected, 8, 3, 4)).toBe("255,0,0,255");
    expect(pixelAfterStroke(selected, 8, 4, 4)).toBe("0,0,0,0");

    // Cropped to columns 0..3: the layer shows only those, drawn at canvas x 0..3.
    const croppedLayer: ImageLayer = {
      ...createLayer(8),
      sourceCrop: { x: 0, y: 0, width: 4, height: 8 },
      cornerQuad: [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 8 }, { x: 0, y: 8 }],
    };
    const clipped = new LayerStroke(croppedLayer, createImage(8, [0, 0, 0, 0]), settingsWith({ diameterPx: 6 }), null, 8, 8);
    clipped.stampDabs([{ x: 4, y: 4 }]);
    expect(pixelAfterStroke(clipped, 8, 3, 4)).toBe("255,0,0,255");
    expect(pixelAfterStroke(clipped, 8, 4, 4)).toBe("0,0,0,0");
  });

  it("measures dabs in canvas pixels on a scaled layer", () => {
    // A 4x4 layer drawn twice as large: a 4 px brush covers about 2 x 2 layer pixels.
    const scaledLayer: ImageLayer = { ...createLayer(4), cornerQuad: [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 8 }, { x: 0, y: 8 }] };
    const stroke = new LayerStroke(scaledLayer, createImage(4, [0, 0, 0, 0]), settingsWith({ kind: "draw", diameterPx: 4 }), null, 8, 8);
    stroke.stampDabs([{ x: 4, y: 4 }]);
    expect(pixelAfterStroke(stroke, 4, 1, 1)).toBe("255,0,0,255");
    expect(pixelAfterStroke(stroke, 4, 2, 2)).toBe("255,0,0,255");
    expect(pixelAfterStroke(stroke, 4, 0, 0)).toBe("0,0,0,0");
  });
});
