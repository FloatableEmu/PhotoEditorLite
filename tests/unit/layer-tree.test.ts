import { describe, expect, it } from "vitest";
import {
  collectReferencedPixelSources,
  createColorLayer,
  createEmptyDocument,
  createImageLayer,
  findLayerById,
  type ImageDocument,
  type LayerNode,
} from "../../src/document/document-model";
import {
  addLayerOnTop,
  countDrawableLayers,
  createNextLayerName,
  findSelectableLayerAtPoint,
  findTopmostLayerAtPoint,
  getLayerTransformQuad,
  groupLayers,
  isLayerDeletionBlocked,
  isLayerEffectivelyLocked,
  isLayerEffectivelyVisible,
  listLayersTopFirst,
  moveLayerInStack,
  removeLayer,
  replaceWithMergedLayer,
  resolveMergeSelection,
  setActiveLayer,
  setColorLayerColor,
  setLayerLocked,
  setLayerVisibility,
  transformLayerFromStart,
  translateLayer,
  ungroupLayer,
} from "../../src/document/layer-operations";
import { computeVisibleLayersRegion, cropCanvasToRect } from "../../src/document/crop-operations";
import type { Quad } from "../../src/document/geometry";
import { asImageLayer } from "./test-helpers";

const RED = { red: 255, green: 0, blue: 0, alpha: 255 };

/** A 10x10 image layer at a position, named after its pixel source. */
function makeImage(name: string, positionX = 0, positionY = 0) {
  return createImageLayer({ name, pixelSourceId: `${name}-pixels`, sourceWidth: 10, sourceHeight: 10, positionX, positionY });
}

/** Builds a document from bottom-to-top layers. */
function buildDocument(layers: readonly LayerNode[]): ImageDocument {
  return layers.reduce((document, layer) => addLayerOnTop(document, layer), createEmptyDocument(100, 100));
}

/** Names in display order (top first), indented by depth with dots. */
const displayNames = (document: ImageDocument): string[] =>
  listLayersTopFirst(document).map(({ node, depth }) => `${".".repeat(depth)}${node.name}`);

/** Looks a layer up by name. */
function findByName(document: ImageDocument, name: string): LayerNode {
  const row = listLayersTopFirst(document).find(({ node }) => node.name === name);
  if (!row) {
    throw new Error(`No layer named ${name}`);
  }
  return row.node;
}

/** a (bottom), b, c (top) grouped as G = [a, b], then c on top. */
function buildGroupedDocument(): ImageDocument {
  const document = buildDocument([makeImage("a"), makeImage("b", 20, 0), makeImage("c", 50, 50)]);
  return groupLayers(document, [findByName(document, "a").id, findByName(document, "b").id], "G");
}

describe("grouping", () => {
  it("puts layers into a group in stack order, where the topmost of them was", () => {
    const document = buildGroupedDocument();
    expect(displayNames(document)).toEqual(["c", "G", ".b", ".a"]);
    expect(document.activeLayerId).toBe(findByName(document, "G").id);
  });

  it("ignores layers already inside another selected group", () => {
    const document = buildGroupedDocument();
    const nested = groupLayers(document, [findByName(document, "G").id, findByName(document, "a").id], "Outer");
    expect(displayNames(nested)).toEqual(["c", "Outer", ".G", "..b", "..a"]);
  });

  it("ungroups in place and keeps the order", () => {
    const document = buildGroupedDocument();
    const ungrouped = ungroupLayer(document, findByName(document, "G").id);
    expect(displayNames(ungrouped)).toEqual(["c", "b", "a"]);
    expect(ungrouped.activeLayerId).toBe(findByName(ungrouped, "b").id);
  });

  it("enters and leaves groups when moving through the stack", () => {
    const document = buildGroupedDocument();
    const cId = findByName(document, "c").id;
    const entered = moveLayerInStack(document, cId, -1);
    expect(displayNames(entered)).toEqual(["G", ".c", ".b", ".a"]);
    const left = moveLayerInStack(entered, cId, 1);
    expect(displayNames(left)).toEqual(["c", "G", ".b", ".a"]);
    // At the very top nothing changes, and the same document comes back.
    expect(moveLayerInStack(left, cId, 1)).toBe(left);
  });

  it("counts only drawing layers and lists every pixel source in groups", () => {
    const document = buildGroupedDocument();
    expect(countDrawableLayers(document)).toBe(3);
    expect(collectReferencedPixelSources(document)).toEqual(new Set(["a-pixels", "b-pixels", "c-pixels"]));
  });
});

describe("groups act as one", () => {
  it("moves every member of a group", () => {
    const document = buildGroupedDocument();
    const moved = translateLayer(document, findByName(document, "G").id, 5, 7);
    expect(asImageLayer(findByName(moved, "a")).cornerQuad[0]).toEqual({ x: 5, y: 7 });
    expect(asImageLayer(findByName(moved, "b")).cornerQuad[0]).toEqual({ x: 25, y: 7 });
    expect(asImageLayer(findByName(moved, "c")).cornerQuad[0]).toEqual({ x: 50, y: 50 });
  });

  it("scales a nested group's members around the group box", () => {
    const document = buildGroupedDocument();
    const group = findByName(document, "G");
    const startQuad = getLayerTransformQuad(document, group)!;
    // The group box spans x 0..30, y 0..10; double it.
    const targetQuad: Quad = [
      { x: 0, y: 0 },
      { x: 60, y: 0 },
      { x: 60, y: 20 },
      { x: 0, y: 20 },
    ];
    const scaled = transformLayerFromStart(document, group, startQuad, targetQuad);
    expect(asImageLayer(findByName(scaled, "b")).cornerQuad[0]).toEqual({ x: 40, y: 0 });
    expect(asImageLayer(findByName(scaled, "b")).cornerQuad[2]).toEqual({ x: 60, y: 20 });
  });

  it("selects the outermost group on the canvas, but keeps a member picked in the panel", () => {
    const document = buildGroupedDocument();
    expect(findSelectableLayerAtPoint(document, { x: 25, y: 5 })?.name).toBe("G");
    const memberActive = setActiveLayer(document, findByName(document, "b").id);
    expect(findSelectableLayerAtPoint(memberActive, { x: 25, y: 5 })?.name).toBe("b");
    // Clicking another member still selects the whole group.
    expect(findSelectableLayerAtPoint(memberActive, { x: 5, y: 5 })?.name).toBe("G");
  });

  it("hides members of a hidden group from hit tests and visibility", () => {
    const document = buildGroupedDocument();
    const hidden = setLayerVisibility(document, findByName(document, "G").id, false);
    expect(findTopmostLayerAtPoint(hidden, { x: 5, y: 5 })).toBeUndefined();
    expect(isLayerEffectivelyVisible(hidden, findByName(hidden, "a").id)).toBe(false);
    expect(computeVisibleLayersRegion(hidden)).toEqual({ x: 50, y: 50, width: 10, height: 10 });
  });

  it("canvas crop shifts layers inside groups too", () => {
    const cropped = cropCanvasToRect(buildGroupedDocument(), { x: 10, y: 0, width: 50, height: 50 });
    expect(asImageLayer(findByName(cropped, "b")).cornerQuad[0]).toEqual({ x: 10, y: 0 });
  });
});

describe("locking", () => {
  it("locks members through their group and blocks deleting around a locked layer", () => {
    const document = buildGroupedDocument();
    const groupId = findByName(document, "G").id;
    const lockedGroup = setLayerLocked(document, groupId, true);
    expect(isLayerEffectivelyLocked(lockedGroup, findByName(lockedGroup, "a").id)).toBe(true);
    expect(isLayerEffectivelyLocked(lockedGroup, findByName(lockedGroup, "c").id)).toBe(false);

    const lockedMember = setLayerLocked(document, findByName(document, "a").id, true);
    expect(isLayerEffectivelyLocked(lockedMember, groupId)).toBe(false);
    // Deleting the group would delete the locked member.
    expect(isLayerDeletionBlocked(lockedMember, groupId)).toBe(true);
    expect(isLayerDeletionBlocked(lockedMember, findByName(lockedMember, "b").id)).toBe(false);
  });

  it("falls back to the layer below, then the parent group, after deleting", () => {
    const document = setActiveLayer(buildGroupedDocument(), null);
    const aId = findByName(document, "a").id;
    const bId = findByName(document, "b").id;
    const withoutB = removeLayer(setActiveLayer(document, bId), bId);
    expect(withoutB.activeLayerId).toBe(aId);
    const withoutBoth = removeLayer(withoutB, aId);
    expect(withoutBoth.activeLayerId).toBe(findByName(document, "G").id);
  });
});

describe("colour layers", () => {
  it("cover the canvas, follow canvas resizes and keep a live colour", () => {
    const colorLayer = createColorLayer("Fill", RED);
    const document = buildDocument([makeImage("a"), colorLayer]);
    expect(getLayerTransformQuad(document, colorLayer)![2]).toEqual({ x: 100, y: 100 });
    const resized = cropCanvasToRect(document, { x: 0, y: 0, width: 40, height: 30 });
    expect(getLayerTransformQuad(resized, findLayerById(resized, colorLayer.id)!)![2]).toEqual({ x: 40, y: 30 });
    const recoloured = setColorLayerColor(document, colorLayer.id, { ...RED, green: 128 });
    expect(findLayerById(recoloured, colorLayer.id)).toMatchObject({ color: { red: 255, green: 128 } });
  });

  it("catch canvas clicks inside the canvas, so they hide the layers below from clicks", () => {
    const document = buildDocument([makeImage("a"), createColorLayer("Fill", RED)]);
    expect(findTopmostLayerAtPoint(document, { x: 5, y: 5 })?.name).toBe("Fill");
    expect(findTopmostLayerAtPoint(document, { x: 150, y: 50 })).toBeUndefined();
    const hidden = setLayerVisibility(document, findByName(document, "Fill").id, false);
    expect(findTopmostLayerAtPoint(hidden, { x: 5, y: 5 })?.name).toBe("a");
  });

  it("are not moved with their group", () => {
    const document = buildDocument([makeImage("a"), createColorLayer("Fill", RED)]);
    const grouped = groupLayers(document, [findByName(document, "a").id, findByName(document, "Fill").id], "G");
    const moved = translateLayer(grouped, findByName(grouped, "G").id, 3, 0);
    expect(findByName(moved, "Fill")).toBe(findByName(grouped, "Fill"));
  });
});

describe("merging", () => {
  it("merges a multi-selection, or the active layer down into the one below in its group", () => {
    const document = buildGroupedDocument();
    const names = (nodes: readonly LayerNode[]) => nodes.map((node) => node.name).join(",");
    expect(names(resolveMergeSelection(document, [findByName(document, "c").id, findByName(document, "G").id]))).toBe("G,c");
    expect(names(resolveMergeSelection(document, [findByName(document, "b").id]))).toBe("a,b");
    // Bottom of its group: nothing below it to merge into.
    expect(resolveMergeSelection(document, [findByName(document, "a").id])).toEqual([]);
  });

  it("puts the merged layer where the topmost merged layer was and removes the rest", () => {
    const document = buildGroupedDocument();
    const mergedNodes = resolveMergeSelection(document, [findByName(document, "c").id, findByName(document, "G").id]);
    const mergedLayer = makeImage("merged");
    const merged = replaceWithMergedLayer(document, mergedNodes, mergedLayer);
    expect(displayNames(merged)).toEqual(["merged"]);
    expect(merged.activeLayerId).toBe(mergedLayer.id);
  });
});

describe("default names", () => {
  it("numbers past the highest existing number", () => {
    const document = buildDocument([makeImage("Layer 1"), makeImage("Layer 4"), makeImage("Layer x")]);
    expect(createNextLayerName(document, "Layer")).toBe("Layer 5");
    expect(createNextLayerName(document, "Group")).toBe("Group 1");
  });
});
