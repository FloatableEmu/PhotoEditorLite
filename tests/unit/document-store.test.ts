import { describe, expect, it } from "vitest";
import { DocumentStore, MAX_HISTORY_STEPS } from "../../src/document/document-store";
import { createEmptyDocument, createImageLayer, type ImageDocument } from "../../src/document/document-model";
import { addLayerOnTop, removeLayer, setActiveLayer, translateLayer } from "../../src/document/layer-operations";
import { asImageLayer } from "./test-helpers";
import { createPixelPatch, extractPixelRect } from "../../src/document/pixel-patch";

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

describe("document store pixel patches", () => {
  /** A store whose layer's 4x4 texture lives in memory, plus helpers to edit and read it. */
  function createStoreWithPixels(): { store: DocumentStore; texture: Uint8Array; paintPixel: (pixelIndex: number, value: number) => void } {
    const { store } = createStoreWithLayer("source-a");
    const texture = new Uint8Array(4 * 4 * 4);
    store.setPixelPatchTarget({
      readPixelRect: (_sourceId, rect) => extractPixelRect(texture, 4, rect),
      writePixelRect: (_sourceId, rect, bytes) => {
        for (let rowIndex = 0; rowIndex < rect.height; rowIndex += 1) {
          texture.set(bytes.subarray(rowIndex * rect.width * 4, (rowIndex + 1) * rect.width * 4), ((rect.y + rowIndex) * 4 + rect.x) * 4);
        }
      },
    });
    /** Edits one pixel in place and records it, like a fill does. */
    const paintPixel = (pixelIndex: number, value: number): void => {
      const rect = { x: pixelIndex % 4, y: Math.floor(pixelIndex / 4), width: 1, height: 1 };
      const patch = createPixelPatch("source-a", rect, extractPixelRect(texture, 4, rect));
      texture.fill(value, pixelIndex * 4, pixelIndex * 4 + 4);
      store.recordPixelEdit([patch]);
    };
    return { store, texture, paintPixel };
  }

  it("undoes and redoes in-place edits in order, mixed with document changes", () => {
    const { store, texture, paintPixel } = createStoreWithPixels();
    const layerId = store.getDocument().layers[0]!.id;
    paintPixel(0, 10);
    store.applyChange((document) => translateLayer(document, layerId, 3, 0));
    paintPixel(0, 20);
    expect(texture[0]).toBe(20);
    store.undo();
    expect(texture[0]).toBe(10);
    expect(firstCornerX(store.getDocument())).toBe(3);
    store.undo();
    expect(firstCornerX(store.getDocument())).toBe(0);
    store.undo();
    expect(texture[0]).toBe(0);
    expect(store.canUndo()).toBe(false);
    store.redo();
    store.redo();
    store.redo();
    expect(texture[0]).toBe(20);
    expect(firstCornerX(store.getDocument())).toBe(3);
  });

  it("joins a document change to a pixel edit as one undo step", () => {
    const { store, texture } = createStoreWithPixels();
    const layerId = store.getDocument().layers[0]!.id;
    const rect = { x: 0, y: 0, width: 1, height: 1 };
    const patch = createPixelPatch("source-a", rect, extractPixelRect(texture, 4, rect));
    texture.fill(77, 0, 4);
    store.recordPixelEdit([patch], (document) => translateLayer(document, layerId, 5, 0));
    expect(firstCornerX(store.getDocument())).toBe(5);
    store.undo();
    expect(texture[0]).toBe(0);
    expect(firstCornerX(store.getDocument())).toBe(0);
    expect(store.canUndo()).toBe(false);
    store.redo();
    expect(texture[0]).toBe(77);
    expect(firstCornerX(store.getDocument())).toBe(5);
  });

  it("notifies listeners for a pixel edit and never merges it into a gesture", () => {
    const { store, paintPixel } = createStoreWithPixels();
    const layerId = store.getDocument().layers[0]!.id;
    let notifications = 0;
    store.subscribe(() => (notifications += 1));
    store.applyChange((document) => translateLayer(document, layerId, 1, 0), { coalesceKey: "drag" });
    paintPixel(5, 99);
    store.applyChange((document) => translateLayer(document, layerId, 1, 0), { coalesceKey: "drag" });
    expect(notifications).toBe(3);
    store.undo();
    store.undo();
    store.undo();
    expect(store.canUndo()).toBe(false);
  });

  it("counts patch memory and trims the oldest steps to fit a budget", () => {
    const { store, paintPixel } = createStoreWithPixels();
    for (let pixelIndex = 0; pixelIndex < 6; pixelIndex += 1) {
      paintPixel(pixelIndex, 50 + pixelIndex);
    }
    expect(store.getPatchMemoryBytes()).toBe(6 * 4);
    let releaseCalls = 0;
    const dropped = store.trimHistoryToBudget(8, () => store.getPatchMemoryBytes(), () => (releaseCalls += 1));
    expect(dropped).toBe(4);
    expect(releaseCalls).toBe(4);
    expect(store.getPatchMemoryBytes()).toBe(8);
    store.undo();
    store.undo();
    expect(store.canUndo()).toBe(false);
  });
});
