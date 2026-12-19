import { describe, expect, it } from "vitest";
import { createEmptyDocument, type TextLayerContent } from "../../src/document/document-model";
import { DocumentStore } from "../../src/document/document-store";
import { addLayerOnTop, replaceLayerPixelSource, setLayerQuad } from "../../src/document/layer-operations";
import { rotateQuad } from "../../src/document/transform-math";
import { createPixelPatch } from "../../src/document/pixel-patch";
import {
  convertTextLayerToPixels,
  createTextLayer,
  findTextLayerAtPoint,
  isTextLayer,
  mapDocumentPointToText,
  mapTextPointToDocument,
  redrawTextLayer,
} from "../../src/document/text-layer-operations";
import { asImageLayer } from "./test-helpers";

const content: TextLayerContent = {
  text: "Hello",
  style: { fontFamily: "Arial", fontSizePx: 20, bold: false, italic: false, alignment: "left", color: { red: 0, green: 0, blue: 0, alpha: 255 } },
  boxWidth: null,
  rasterRect: { x: -8, y: -8, width: 66, height: 40 },
};

/** A document holding one text layer anchored at (100, 50). */
function createDocumentWithText() {
  const layer = createTextLayer("Hello", { x: 100, y: 50 }, content, "source-text");
  return { document: addLayerOnTop(createEmptyDocument(400, 300), layer), layerId: layer.id };
}

function expectPointClose(actual: { x: number; y: number } | null, expected: { x: number; y: number }): void {
  expect(actual).not.toBeNull();
  expect(actual!.x).toBeCloseTo(expected.x, 6);
  expect(actual!.y).toBeCloseTo(expected.y, 6);
}

describe("text layer placement", () => {
  it("puts text space (0, 0) at the anchor, with the pixels around it", () => {
    const { document, layerId } = createDocumentWithText();
    const layer = asImageLayer(document.layers[0]);
    expect(layer.id).toBe(layerId);
    expect(layer.cornerQuad[0]).toEqual({ x: 92, y: 42 });
    expectPointClose(isTextLayer(layer) ? mapTextPointToDocument(layer, { x: 0, y: 0 }) : null, { x: 100, y: 50 });
  });

  it("keeps the anchor and the rotation when redrawn at a different size", () => {
    const { document, layerId } = createDocumentWithText();
    const layer = asImageLayer(document.layers[0]);
    const rotated = setLayerQuad(document, layerId, rotateQuad(layer.cornerQuad, { x: 100, y: 50 }, Math.PI / 2));
    const longer: TextLayerContent = { ...content, text: "Hello there", rasterRect: { x: -8, y: -8, width: 126, height: 40 } };
    const redrawn = asImageLayer(redrawTextLayer(rotated, layerId, longer, "source-longer").layers[0]);
    expect(redrawn.pixelSourceId).toBe("source-longer");
    expect(redrawn.sourceWidth).toBe(126);
    if (!isTextLayer(redrawn)) {
      throw new Error("expected a text layer");
    }
    expectPointClose(mapTextPointToDocument(redrawn, { x: 0, y: 0 }), { x: 100, y: 50 });
    // Rotated 90° clockwise: text running right now runs down the canvas.
    expectPointClose(mapTextPointToDocument(redrawn, { x: 100, y: 0 }), { x: 100, y: 150 });
    expectPointClose(mapDocumentPointToText(redrawn, { x: 100, y: 150 }), { x: 100, y: 0 });
  });

  it("finds the topmost text layer under a point", () => {
    const { document, layerId } = createDocumentWithText();
    expect(findTextLayerAtPoint(document, { x: 110, y: 55 })?.id).toBe(layerId);
    expect(findTextLayerAtPoint(document, { x: 300, y: 250 })).toBeUndefined();
  });
});

describe("turning text into pixels", () => {
  it("drops the text but keeps the pixels and placement", () => {
    const { document, layerId } = createDocumentWithText();
    const converted = asImageLayer(convertTextLayerToPixels(document, layerId).layers[0]);
    expect(converted.text).toBeUndefined();
    expect(converted.pixelSourceId).toBe("source-text");
    expect(converted.cornerQuad).toEqual(asImageLayer(document.layers[0]).cornerQuad);
  });

  it("happens when the layer gets different pixels", () => {
    const { document, layerId } = createDocumentWithText();
    expect(asImageLayer(replaceLayerPixelSource(document, layerId, "source-filled").layers[0]).text).toBeUndefined();
  });

  it("happens when its pixels are edited in place, and undo brings the text back", () => {
    const { document } = createDocumentWithText();
    const store = new DocumentStore(document);
    const patch = createPixelPatch("source-text", { x: 0, y: 0, width: 1, height: 1 }, new Uint8Array(4));
    store.recordPixelEdit([patch]);
    expect(asImageLayer(store.getDocument().layers[0]).text).toBeUndefined();
    store.undo();
    expect(asImageLayer(store.getDocument().layers[0]).text?.text).toBe("Hello");
  });
});
