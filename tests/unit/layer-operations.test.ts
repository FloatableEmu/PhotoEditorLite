import { describe, expect, it } from "vitest";
import { createEmptyDocument, createImageLayer, type ImageDocument } from "../../src/document/document-model";
import {
  addLayerOnTop,
  findTopmostLayerAtPoint,
  moveLayerInStack,
  removeLayer,
  setLayerOpacity,
  setLayerVisibility,
  translateLayer,
} from "../../src/document/layer-operations";

/** Builds a document with three 100x100 layers stacked at the same spot. */
function buildThreeLayerDocument(): ImageDocument {
  let document = createEmptyDocument(500, 500);
  for (const name of ["bottom", "middle", "top"]) {
    document = addLayerOnTop(
      document,
      createImageLayer({ name, pixelSourceId: `source-${name}`, sourceWidth: 100, sourceHeight: 100, positionX: 0, positionY: 0 }),
    );
  }
  return document;
}

const layerNames = (document: ImageDocument): string[] => document.layers.map((layer) => layer.name);

describe("layer operations", () => {
  it("adds on top and activates the new layer", () => {
    const document = buildThreeLayerDocument();
    expect(layerNames(document)).toEqual(["bottom", "middle", "top"]);
    expect(document.activeLayerId).toBe(document.layers[2]!.id);
  });

  it("never mutates the input document", () => {
    const document = buildThreeLayerDocument();
    const snapshot = JSON.stringify(document);
    translateLayer(document, document.layers[0]!.id, 5, 5);
    moveLayerInStack(document, document.layers[0]!.id, 2);
    removeLayer(document, document.layers[1]!.id);
    expect(JSON.stringify(document)).toBe(snapshot);
  });

  it("reorders with clamping", () => {
    const document = buildThreeLayerDocument();
    const bottomId = document.layers[0]!.id;
    expect(layerNames(moveLayerInStack(document, bottomId, 1))).toEqual(["middle", "bottom", "top"]);
    expect(layerNames(moveLayerInStack(document, bottomId, 99))).toEqual(["middle", "top", "bottom"]);
    expect(moveLayerInStack(document, bottomId, -1)).toBe(document);
  });

  it("activates the layer below when deleting the active layer", () => {
    const document = buildThreeLayerDocument();
    const afterRemoval = removeLayer(document, document.layers[2]!.id);
    expect(layerNames(afterRemoval)).toEqual(["bottom", "middle"]);
    expect(afterRemoval.activeLayerId).toBe(document.layers[1]!.id);
  });

  it("clamps opacity", () => {
    const document = buildThreeLayerDocument();
    const layerId = document.layers[0]!.id;
    expect(setLayerOpacity(document, layerId, 7).layers[0]!.opacity).toBe(1);
    expect(setLayerOpacity(document, layerId, -1).layers[0]!.opacity).toBe(0);
  });

  it("hit-tests the topmost visible layer", () => {
    const document = buildThreeLayerDocument();
    expect(findTopmostLayerAtPoint(document, { x: 50, y: 50 })?.name).toBe("top");
    const topHidden = setLayerVisibility(document, document.layers[2]!.id, false);
    expect(findTopmostLayerAtPoint(topHidden, { x: 50, y: 50 })?.name).toBe("middle");
    const middleMoved = translateLayer(topHidden, document.layers[1]!.id, 200, 0);
    expect(findTopmostLayerAtPoint(middleMoved, { x: 50, y: 50 })?.name).toBe("bottom");
    expect(findTopmostLayerAtPoint(middleMoved, { x: 450, y: 450 })).toBeUndefined();
  });
});
