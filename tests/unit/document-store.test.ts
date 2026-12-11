import { describe, expect, it } from "vitest";
import { DocumentStore, MAX_HISTORY_STEPS } from "../../src/document/document-store";
import { createEmptyDocument, createImageLayer, type ImageDocument } from "../../src/document/document-model";
import { addLayerOnTop, removeLayer, setActiveLayer, translateLayer } from "../../src/document/layer-operations";
import { asImageLayer } from "./test-helpers";

/** Creates a store holding one 10x10 layer backed by the given source id. */
function createStoreWithLayer(pixelSourceId = "source-a"): { store: DocumentStore; layerId: string } {
  const layer = createImageLayer({ name: "a", pixelSourceId, sourceWidth: 10, sourceHeight: 10, positionX: 0, positionY: 0 });
  const store = new DocumentStore(addLayerOnTop(createEmptyDocument(100, 100), layer));
  return { store, layerId: layer.id };
}

const firstCornerX = (document: ImageDocument): number => asImageLayer(document.layers[0]).cornerQuad[0].x;

describe("document store history", () => {
  it("undoes and redoes a change", () => {
    const { store, layerId } = createStoreWithLayer();
    store.applyChange((document) => translateLayer(document, layerId, 5, 0));
    expect(firstCornerX(store.getDocument())).toBe(5);
    store.undo();
    expect(firstCornerX(store.getDocument())).toBe(0);
    store.redo();
    expect(firstCornerX(store.getDocument())).toBe(5);
  });

  it("merges a gesture with one coalesce key into a single step", () => {
    const { store, layerId } = createStoreWithLayer();
    for (let step = 0; step < 10; step += 1) {
      store.applyChange((document) => translateLayer(document, layerId, 1, 0), { coalesceKey: "move-1" });
    }
    store.applyChange((document) => translateLayer(document, layerId, 1, 0), { coalesceKey: "move-2" });
    store.undo();
    expect(firstCornerX(store.getDocument())).toBe(10);
    store.undo();
    expect(firstCornerX(store.getDocument())).toBe(0);
    expect(store.canUndo()).toBe(false);
  });

  it("does not record selection-only changes", () => {
    const { store } = createStoreWithLayer();
    store.applyChange((document) => setActiveLayer(document, null), { recordHistory: false });
    expect(store.canUndo()).toBe(false);
  });

  it("clears redo after a new change", () => {
    const { store, layerId } = createStoreWithLayer();
    store.applyChange((document) => translateLayer(document, layerId, 1, 0));
    store.undo();
    store.applyChange((document) => translateLayer(document, layerId, 2, 0));
    expect(store.canRedo()).toBe(false);
  });

  it("keeps pixel sources of deleted layers while history needs them", () => {
    const { store, layerId } = createStoreWithLayer("source-kept");
    store.applyChange((document) => removeLayer(document, layerId));
    expect(store.getDocument().layers).toHaveLength(0);
    expect(store.collectAllReferencedPixelSources().has("source-kept")).toBe(true);
    store.resetWithDocument(createEmptyDocument());
    expect(store.collectAllReferencedPixelSources().size).toBe(0);
  });

  it("caps history length", () => {
    const { store, layerId } = createStoreWithLayer();
    for (let step = 0; step < MAX_HISTORY_STEPS + 10; step += 1) {
      store.applyChange((document) => translateLayer(document, layerId, 1, 0));
    }
    let undoCount = 0;
    while (store.canUndo()) {
      store.undo();
      undoCount += 1;
    }
    expect(undoCount).toBe(MAX_HISTORY_STEPS);
  });
});
