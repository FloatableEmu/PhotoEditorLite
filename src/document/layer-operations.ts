/**
 * Pure document operations on the layer tree. Each takes a document and
 * returns a new one without mutating the input, so the store (and the undo
 * history) can keep old snapshots safely. Unchanged branches of the tree are
 * shared between snapshots. Operations on an unknown layer id return the
 * input unchanged rather than throwing.
 *
 * Tree terms: a node's "siblings" are the array it lives in (document.layers
 * at the top level, or a group's children). Index 0 is the bottom.
 */
import {
  applyMatrixToPoint,
  computeUnitSquareToQuadMatrix,
  createQuadFromRect,
  getQuadBounds,
  invertMatrix3,
  isPointInsideQuad,
  translateQuad,
  type Matrix3,
  type Point,
  type Quad,
  type Rect,
} from "./geometry";
import { computeQuadCentroid } from "./transform-math";
import {
  createGroupLayer,
  findLayerWithAncestors,
  forEachLayerNode,
  type GroupLayer,
  type ImageDocument,
  type ImageLayer,
  type LayerId,
  type LayerNode,
  type PixelSourceId,
  type RgbaColor,
} from "./document-model";

// ---------------------------------------------------------------------------
// Tree plumbing
// ---------------------------------------------------------------------------

/**
 * Rebuilds the tree with one node replaced. Branches that do not contain the
 * node are reused as-is.
 * @param nodes - Siblings to search.
 * @param layerId - Node to replace.
 * @param updateNodeFn - Returns the replacement.
 * @returns New siblings array, or the same array when the node is not found.
 */
function mapNodeInTree(
  nodes: readonly LayerNode[],
  layerId: LayerId,
  updateNodeFn: (node: LayerNode) => LayerNode,
): readonly LayerNode[] {
  let changed = false;
  const mappedNodes = nodes.map((node) => {
    if (node.id === layerId) {
      changed = true;
      return updateNodeFn(node);
    }
    if (node.kind === "group") {
      const mappedChildren = mapNodeInTree(node.children, layerId, updateNodeFn);
      if (mappedChildren !== node.children) {
        changed = true;
        return { ...node, children: mappedChildren };
      }
    }
    return node;
  });
  return changed ? mappedNodes : nodes;
}

/**
 * Replaces one node (of any kind) by applying an updater to it.
 * @returns Updated document, or the same document if the node does not exist.
 */
function updateNode(document: ImageDocument, layerId: LayerId, updateNodeFn: (node: LayerNode) => LayerNode): ImageDocument {
  const layers = mapNodeInTree(document.layers, layerId, updateNodeFn);
  return layers === document.layers ? document : { ...document, layers };
}

/** Replaces one image layer; other kinds are left unchanged. */
function updateImageLayer(document: ImageDocument, layerId: LayerId, updateLayerFn: (layer: ImageLayer) => ImageLayer): ImageDocument {
  return updateNode(document, layerId, (node) => (node.kind === "image" ? updateLayerFn(node) : node));
}

/**
 * Applies an updater to every image layer inside a node (the node itself if
 * it is an image). Colour layers always fill the canvas and are skipped.
 */
function mapImagesInNode(node: LayerNode, updateLayerFn: (layer: ImageLayer) => ImageLayer): LayerNode {
  if (node.kind === "image") {
    return updateLayerFn(node);
  }
  if (node.kind === "group") {
    return { ...node, children: node.children.map((child) => mapImagesInNode(child, updateLayerFn)) };
  }
  return node;
}

/** Where a node sits: its parent group (null at the top level) and index among its siblings. */
interface NodePosition {
  readonly parentId: LayerId | null;
  readonly siblings: readonly LayerNode[];
  readonly index: number;
}

/**
 * @param document - Document to search.
 * @param layerId - Node to find.
 * @returns Its position, or undefined if absent.
 */
function findNodePosition(document: ImageDocument, layerId: LayerId): NodePosition | undefined {
  const located = findLayerWithAncestors(document, layerId);
  if (!located) {
    return undefined;
  }
  const parent = located.ancestors[located.ancestors.length - 1];
  const siblings = parent ? parent.children : document.layers;
  return { parentId: parent ? parent.id : null, siblings, index: siblings.findIndex((node) => node.id === layerId) };
}

/** Replaces the siblings array of a parent (null = top level). */
function replaceSiblings(document: ImageDocument, parentId: LayerId | null, siblings: readonly LayerNode[]): ImageDocument {
  if (parentId === null) {
    return { ...document, layers: siblings };
  }
  return updateNode(document, parentId, (node) => (node.kind === "group" ? { ...node, children: siblings } : node));
}

/** Removes a node from wherever it is. */
function detachNode(document: ImageDocument, layerId: LayerId): ImageDocument {
  const position = findNodePosition(document, layerId);
  if (!position) {
    return document;
  }
  return replaceSiblings(document, position.parentId, position.siblings.filter((node) => node.id !== layerId));
}

/** Inserts nodes into a parent's siblings at an index (clamped). */
function insertNodes(document: ImageDocument, parentId: LayerId | null, index: number, nodes: readonly LayerNode[]): ImageDocument {
  const siblings = parentId === null ? document.layers : (findLayerWithAncestors(document, parentId)?.node as GroupLayer | undefined)?.children;
  if (!siblings) {
    return document;
  }
  const clampedIndex = Math.min(siblings.length, Math.max(0, index));
  return replaceSiblings(document, parentId, [...siblings.slice(0, clampedIndex), ...nodes, ...siblings.slice(clampedIndex)]);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * @param document - Document to inspect.
 * @param layerId - Node to test.
 * @returns True when the node or any group around it is locked.
 */
export function isLayerEffectivelyLocked(document: ImageDocument, layerId: LayerId): boolean {
  const located = findLayerWithAncestors(document, layerId);
  return !!located && (located.node.locked || located.ancestors.some((group) => group.locked));
}

/**
 * @param document - Document to inspect.
 * @param layerId - Node to test.
 * @returns True when the node and every group around it are visible.
 */
export function isLayerEffectivelyVisible(document: ImageDocument, layerId: LayerId): boolean {
  const located = findLayerWithAncestors(document, layerId);
  return !!located && located.node.visible && located.ancestors.every((group) => group.visible);
}

/**
 * @param document - Document to inspect.
 * @param layerId - Node to test.
 * @returns True when locking it (or a group around it) would be violated by deleting it:
 *   the node, an ancestor, or any descendant is locked.
 */
export function isLayerDeletionBlocked(document: ImageDocument, layerId: LayerId): boolean {
  const located = findLayerWithAncestors(document, layerId);
  if (!located) {
    return false;
  }
  if (isLayerEffectivelyLocked(document, layerId)) {
    return true;
  }
  let hasLockedDescendant = false;
  if (located.node.kind === "group") {
    forEachLayerNode(located.node.children, (child) => {
      hasLockedDescendant ||= child.locked;
    });
  }
  return hasLockedDescendant;
}

/**
 * The bounding box of what a node covers on the canvas.
 * Images use their outline; colour layers cover the canvas; groups unite their members.
 * @param document - Document (for the canvas size).
 * @param node - Node to measure.
 * @returns Bounds in document pixels, or null for an empty group.
 */
export function computeLayerBounds(document: ImageDocument, node: LayerNode): Rect | null {
  if (node.kind === "image") {
    return getQuadBounds(node.cornerQuad);
  }
  if (node.kind === "color") {
    return { x: 0, y: 0, width: document.widthPx, height: document.heightPx };
  }
  const childBounds = node.children.map((child) => computeLayerBounds(document, child)).filter((bounds): bounds is Rect => bounds !== null);
  if (childBounds.length === 0) {
    return null;
  }
  const left = Math.min(...childBounds.map((bounds) => bounds.x));
  const top = Math.min(...childBounds.map((bounds) => bounds.y));
  const right = Math.max(...childBounds.map((bounds) => bounds.x + bounds.width));
  const bottom = Math.max(...childBounds.map((bounds) => bounds.y + bounds.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * The box the Transform tool shows for a node: an image's own corners, or the
 * bounding rectangle of a group or colour layer.
 * @returns The quad, or null for an empty group.
 */
export function getLayerTransformQuad(document: ImageDocument, node: LayerNode): Quad | null {
  if (node.kind === "image") {
    return node.cornerQuad;
  }
  const bounds = computeLayerBounds(document, node);
  return bounds ? createQuadFromRect(bounds) : null;
}

/**
 * Finds the topmost visible leaf (image or colour layer) under a point.
 * Hit testing uses outlines, not per-pixel alpha. Hidden groups hide their members.
 * @param document - Document to search.
 * @param documentPoint - Point in document pixels.
 * @returns The leaf, or undefined when nothing is under the point.
 */
export function findTopmostLayerAtPoint(document: ImageDocument, documentPoint: Point): LayerNode | undefined {
  const searchNodes = (nodes: readonly LayerNode[]): LayerNode | undefined => {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index]!;
      if (!node.visible) {
        continue;
      }
      if (node.kind === "group") {
        const hit = searchNodes(node.children);
        if (hit) {
          return hit;
        }
        continue;
      }
      // Colour layers cover the whole canvas, so they catch every click inside it.
      // Layers below are picked in the Layers panel, or by hiding the colour layer.
      const isHit =
        node.kind === "image"
          ? isPointInsideQuad(node.cornerQuad, documentPoint)
          : documentPoint.x >= 0 && documentPoint.y >= 0 && documentPoint.x < document.widthPx && documentPoint.y < document.heightPx;
      if (isHit) {
        return node;
      }
    }
    return undefined;
  };
  return searchNodes(document.layers);
}

/**
 * What a canvas click selects. Grouped layers act as one, so a click on a
 * layer inside a group selects its outermost group, unless the hit layer is
 * (inside) the already-active node: then the active node stays selected, so a
 * member picked in the Layers panel can still be dragged on its own.
 * @param document - Document to search.
 * @param documentPoint - Point in document pixels.
 * @returns The layer or group to select, or undefined for empty canvas.
 */
export function findSelectableLayerAtPoint(document: ImageDocument, documentPoint: Point): LayerNode | undefined {
  const hitLeaf = findTopmostLayerAtPoint(document, documentPoint);
  const located = hitLeaf ? findLayerWithAncestors(document, hitLeaf.id) : undefined;
  if (!located) {
    return undefined;
  }
  const hitPath = [...located.ancestors, located.node];
  const activeOnPath = hitPath.find((node) => node.id === document.activeLayerId);
  return activeOnPath ?? hitPath[0];
}

/**
 * Counts layers that draw something (images and colour layers), ignoring groups.
 * @param document - Document to count.
 * @returns Number of leaf layers.
 */
export function countDrawableLayers(document: ImageDocument): number {
  let drawableCount = 0;
  forEachLayerNode(document.layers, (node) => {
    if (node.kind !== "group") {
      drawableCount += 1;
    }
  });
  return drawableCount;
}

/**
 * The layer list as displayed: top of the stack first, members right below
 * their group, with nesting depth.
 * @param document - Document to list.
 * @returns Rows in display order.
 */
export function listLayersTopFirst(document: ImageDocument): { node: LayerNode; depth: number }[] {
  const rows: { node: LayerNode; depth: number }[] = [];
  const addRows = (nodes: readonly LayerNode[], depth: number): void => {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index]!;
      rows.push({ node, depth });
      if (node.kind === "group") {
        addRows(node.children, depth + 1);
      }
    }
  };
  addRows(document.layers, 0);
  return rows;
}

/**
 * Picks a Photoshop-style default name: the base name plus the next number
 * not used by any layer with that base ("Layer 1", "Layer 2"…).
 * @param document - Document whose names to avoid.
 * @param baseName - Name without the number, such as "Layer" or "Group".
 * @returns The new name.
 */
export function createNextLayerName(document: ImageDocument, baseName: string): string {
  const numberedNamePattern = new RegExp(`^${escapeRegExp(baseName)} (\\d+)$`);
  let highestNumber = 0;
  forEachLayerNode(document.layers, (node) => {
    const match = numberedNamePattern.exec(node.name);
    if (match) {
      highestNumber = Math.max(highestNumber, Number(match[1]));
    }
  });
  return `${baseName} ${highestNumber + 1}`;
}

/** Escapes text for literal use inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

/**
 * Adds a layer at the top of the stack and makes it active.
 * @param document - Source document.
 * @param layer - Layer to add.
 * @returns Updated document.
 */
export function addLayerOnTop(document: ImageDocument, layer: LayerNode): ImageDocument {
  return { ...document, layers: [...document.layers, layer], activeLayerId: layer.id };
}

/**
 * Inserts a layer directly above another one (inside the same group) and
 * makes it active. If the reference layer is missing, the new layer goes on top.
 * @param document - Source document.
 * @param layer - Layer to insert.
 * @param referenceLayerId - Layer the new one should sit above.
 * @returns Updated document.
 */
export function insertLayerAbove(document: ImageDocument, layer: LayerNode, referenceLayerId: LayerId | null): ImageDocument {
  const position = referenceLayerId === null ? undefined : findNodePosition(document, referenceLayerId);
  if (!position) {
    return addLayerOnTop(document, layer);
  }
  return { ...insertNodes(document, position.parentId, position.index + 1, [layer]), activeLayerId: layer.id };
}

/**
 * Removes a layer (a group is removed with everything in it). If it was
 * active, the layer below it, or failing that its group or the new top
 * layer, becomes active.
 * @param document - Source document.
 * @param layerId - Layer to remove.
 * @returns Updated document.
 */
export function removeLayer(document: ImageDocument, layerId: LayerId): ImageDocument {
  const position = findNodePosition(document, layerId);
  if (!position) {
    return document;
  }
  const withoutLayer = detachNode(document, layerId);
  let activeLayerId = document.activeLayerId;
  const activeWasRemoved = activeLayerId !== null && !findLayerWithAncestors(withoutLayer, activeLayerId);
  if (activeWasRemoved) {
    const remainingSiblings = position.siblings.filter((node) => node.id !== layerId);
    const fallbackNode = remainingSiblings[Math.max(0, position.index - 1)] ?? null;
    const topNode = withoutLayer.layers[withoutLayer.layers.length - 1];
    activeLayerId = fallbackNode?.id ?? position.parentId ?? topNode?.id ?? null;
  }
  return { ...withoutLayer, activeLayerId };
}

/**
 * Moves a layer up (positive steps) or down (negative steps), one position
 * per step, Photoshop-style: stepping onto a group enters it (as its bottom
 * member going up, its top member going down), and stepping past the edge of
 * the current group leaves it.
 * @param document - Source document.
 * @param layerId - Layer to move.
 * @param steps - Number of positions; positive is toward the top.
 * @returns Updated document.
 */
export function moveLayerInStack(document: ImageDocument, layerId: LayerId, steps: number): ImageDocument {
  let updated = document;
  for (let stepIndex = 0; stepIndex < Math.abs(steps); stepIndex += 1) {
    updated = moveLayerOneStep(updated, layerId, steps > 0 ? 1 : -1);
  }
  return updated;
}

/** One step of moveLayerInStack. */
function moveLayerOneStep(document: ImageDocument, layerId: LayerId, direction: 1 | -1): ImageDocument {
  const position = findNodePosition(document, layerId);
  if (!position) {
    return document;
  }
  const movingNode = position.siblings[position.index]!;
  const neighbourIndex = position.index + direction;
  const neighbour = position.siblings[neighbourIndex];
  if (neighbour) {
    const withoutNode = detachNode(document, layerId);
    if (neighbour.kind === "group") {
      // Enter the neighbouring group at the edge facing us.
      const enterIndex = direction > 0 ? 0 : neighbour.children.length;
      return insertNodes(withoutNode, neighbour.id, enterIndex, [movingNode]);
    }
    return insertNodes(withoutNode, position.parentId, neighbourIndex, [movingNode]);
  }
  if (position.parentId === null) {
    return document; // already at the top or bottom of the whole stack
  }
  // Leave the group: just above it going up, just below it going down.
  const withoutNode = detachNode(document, layerId);
  const parentPosition = findNodePosition(withoutNode, position.parentId)!;
  const exitIndex = direction > 0 ? parentPosition.index + 1 : parentPosition.index;
  return insertNodes(withoutNode, parentPosition.parentId, exitIndex, [movingNode]);
}

/**
 * Puts layers into a new group, which takes the place of the topmost of
 * them. Layers inside another selected group stay where they are (they move
 * with it). Members keep their stack order.
 * @param document - Source document.
 * @param layerIds - Layers to group (any order, any depth).
 * @param groupName - Name for the new group.
 * @returns Updated document with the group active, or the same document if no id exists.
 */
export function groupLayers(document: ImageDocument, layerIds: readonly LayerId[], groupName: string): ImageDocument {
  const members = resolveOutermostSelection(document, layerIds);
  if (members.length === 0) {
    return document;
  }
  const anchorPosition = findNodePosition(document, members[members.length - 1]!.id)!;
  const group = createGroupLayer(groupName, members);
  // Insert the group just above the anchor, then take the members out of their old places.
  let updated = insertNodes(document, anchorPosition.parentId, anchorPosition.index + 1, [group]);
  for (const member of members) {
    updated = detachNodeOutsideGroup(updated, member.id, group.id);
  }
  return { ...updated, activeLayerId: group.id };
}

/**
 * The selected layers that are not inside another selected group (those
 * travel with their group), in stack order.
 * @param document - Document to search.
 * @param layerIds - Selected layers, any order, any depth; unknown ids are ignored.
 * @returns The outermost selected nodes, bottom to top.
 */
export function resolveOutermostSelection(document: ImageDocument, layerIds: readonly LayerId[]): LayerNode[] {
  const requested = new Set(layerIds);
  // Display order (top first) gives a stable, stack-ordered list of the selected nodes.
  return listLayersTopFirst(document)
    .filter(({ node }) => requested.has(node.id))
    .filter(({ node }) => !findLayerWithAncestors(document, node.id)!.ancestors.some((group) => requested.has(group.id)))
    .map(({ node }) => node)
    .reverse();
}

/**
 * Which layers "Merge layers" combines: the outermost selected layers when
 * two or more are selected; with one selected, that layer and the layer
 * directly below it in the same group ("Merge Down").
 * @param document - Current document.
 * @param selectedIds - Panel selection (includes the active layer).
 * @returns The layers to merge, bottom to top, or an empty list when there is nothing to merge.
 */
export function resolveMergeSelection(document: ImageDocument, selectedIds: readonly LayerId[]): LayerNode[] {
  const outermost = resolveOutermostSelection(document, selectedIds);
  if (outermost.length !== 1) {
    return outermost.length > 1 ? outermost : [];
  }
  const position = findNodePosition(document, outermost[0]!.id)!;
  const layerBelow = position.siblings[position.index - 1];
  return layerBelow ? [layerBelow, outermost[0]!] : [];
}

/**
 * Replaces merged layers with their flattened result, which takes the place
 * of the topmost of them and becomes active. The renderer produces the
 * pixels; this only rearranges the document.
 * @param document - Source document.
 * @param mergedNodes - Layers that were merged (from resolveMergeSelection), bottom to top.
 * @param mergedLayer - New image layer holding the flattened pixels.
 * @returns Updated document.
 */
export function replaceWithMergedLayer(document: ImageDocument, mergedNodes: readonly LayerNode[], mergedLayer: ImageLayer): ImageDocument {
  const topNode = mergedNodes[mergedNodes.length - 1];
  if (!topNode) {
    return document;
  }
  let updated = insertLayerAbove(document, mergedLayer, topNode.id);
  for (const mergedNode of mergedNodes) {
    updated = detachNode(updated, mergedNode.id);
  }
  return { ...updated, activeLayerId: mergedLayer.id };
}

/** Removes the copy of a node that is not inside the given group (used while grouping). */
function detachNodeOutsideGroup(document: ImageDocument, layerId: LayerId, keepInsideGroupId: LayerId): ImageDocument {
  const removeFrom = (nodes: readonly LayerNode[]): readonly LayerNode[] =>
    nodes
      .filter((node) => node.id !== layerId)
      .map((node) => (node.kind === "group" && node.id !== keepInsideGroupId ? { ...node, children: removeFrom(node.children) } : node));
  return { ...document, layers: removeFrom(document.layers) };
}

/**
 * Replaces a group with its members, in place and in order.
 * @param document - Source document.
 * @param groupId - Group to dissolve.
 * @returns Updated document (the top member becomes active), or the same document if it is not a group.
 */
export function ungroupLayer(document: ImageDocument, groupId: LayerId): ImageDocument {
  const position = findNodePosition(document, groupId);
  const group = position?.siblings[position.index];
  if (!position || !group || group.kind !== "group") {
    return document;
  }
  const siblings = [...position.siblings.slice(0, position.index), ...group.children, ...position.siblings.slice(position.index + 1)];
  const topMember = group.children[group.children.length - 1];
  const updated = replaceSiblings(document, position.parentId, siblings);
  const activeLayerId = document.activeLayerId === groupId ? (topMember?.id ?? null) : document.activeLayerId;
  return { ...updated, activeLayerId };
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

/**
 * Points a layer at different pixels of the same size (a destructive edit
 * such as a fill). The old pixel source stays alive while undo history
 * still references it. A text layer becomes a plain image layer, because
 * its pixels no longer come from its text.
 * @param document - Source document.
 * @param layerId - Image layer to update.
 * @param pixelSourceId - Replacement pixels; must match the layer's source size.
 * @returns Updated document.
 */
export function replaceLayerPixelSource(document: ImageDocument, layerId: LayerId, pixelSourceId: PixelSourceId): ImageDocument {
  return updateImageLayer(document, layerId, (layer) => {
    const { text: _droppedText, ...plainLayer } = layer;
    return { ...plainLayer, pixelSourceId };
  });
}

/**
 * Shows or hides a layer or group.
 * @returns Updated document.
 */
export function setLayerVisibility(document: ImageDocument, layerId: LayerId, visible: boolean): ImageDocument {
  return updateNode(document, layerId, (node) => ({ ...node, visible }));
}

/**
 * Locks or unlocks a layer or group.
 * @returns Updated document.
 */
export function setLayerLocked(document: ImageDocument, layerId: LayerId, locked: boolean): ImageDocument {
  return updateNode(document, layerId, (node) => ({ ...node, locked }));
}

/**
 * Sets layer or group opacity, clamped to 0..1.
 * @returns Updated document.
 */
export function setLayerOpacity(document: ImageDocument, layerId: LayerId, opacity: number): ImageDocument {
  const clampedOpacity = Math.min(1, Math.max(0, opacity));
  return updateNode(document, layerId, (node) => ({ ...node, opacity: clampedOpacity }));
}

/**
 * Changes a colour layer's colour.
 * @returns Updated document (unchanged for other kinds).
 */
export function setColorLayerColor(document: ImageDocument, layerId: LayerId, color: RgbaColor): ImageDocument {
  return updateNode(document, layerId, (node) => (node.kind === "color" ? { ...node, color } : node));
}

/**
 * Selects the active layer. Unknown ids clear the selection.
 * @param document - Source document.
 * @param layerId - Layer to activate, or null for none.
 * @returns Updated document.
 */
export function setActiveLayer(document: ImageDocument, layerId: LayerId | null): ImageDocument {
  const exists = layerId !== null && findLayerWithAncestors(document, layerId) !== undefined;
  const activeLayerId = exists ? layerId : null;
  return activeLayerId === document.activeLayerId ? document : { ...document, activeLayerId };
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/**
 * Moves a layer, or every image in a group, on the canvas.
 * @param document - Source document.
 * @param layerId - Layer or group to move.
 * @param deltaX - Horizontal offset in document pixels.
 * @param deltaY - Vertical offset in document pixels.
 * @returns Updated document.
 */
export function translateLayer(document: ImageDocument, layerId: LayerId, deltaX: number, deltaY: number): ImageDocument {
  return updateNode(document, layerId, (node) =>
    mapImagesInNode(node, (layer) => ({ ...layer, cornerQuad: translateQuad(layer.cornerQuad, deltaX, deltaY) })),
  );
}

/**
 * Replaces an image layer's placement quad.
 * @returns Updated document.
 */
export function setLayerQuad(document: ImageDocument, layerId: LayerId, cornerQuad: Quad): ImageDocument {
  return updateImageLayer(document, layerId, (layer) => ({ ...layer, cornerQuad }));
}

/**
 * Applies a transform drag to a layer or group, always starting from the
 * node as it was when the drag began (so repeated steps never accumulate
 * error). The mapping from the start box to the new box is a homography; for
 * a group every member image's corners go through it. Because homographies
 * compose, each member ends up exactly where it would if the group were one
 * flat image.
 * @param document - Current document.
 * @param startNode - The node as it was when the drag started.
 * @param startQuad - Its transform box at the start (getLayerTransformQuad).
 * @param targetQuad - Where that box should be now.
 * @returns Updated document (unchanged if either quad is degenerate).
 */
export function transformLayerFromStart(document: ImageDocument, startNode: LayerNode, startQuad: Quad, targetQuad: Quad): ImageDocument {
  if (startNode.kind === "image") {
    return setLayerQuad(document, startNode.id, targetQuad);
  }
  const startToTarget = computeQuadToQuadMatrix(startQuad, targetQuad);
  if (!startToTarget) {
    return document;
  }
  const mapCorner = (corner: Point): Point => applyMatrixToPoint(startToTarget, corner) ?? corner;
  const transformedNode = mapImagesInNode(startNode, (layer) => ({
    ...layer,
    cornerQuad: layer.cornerQuad.map(mapCorner) as unknown as Quad,
  }));
  return updateNode(document, startNode.id, () => transformedNode);
}

/**
 * The homography taking one quad's corners to another's.
 * @returns Row-major matrix, or null if either quad is degenerate.
 */
function computeQuadToQuadMatrix(fromQuad: Quad, toQuad: Quad): Matrix3 | null {
  const unitToFrom = computeUnitSquareToQuadMatrix(fromQuad);
  const unitToTo = computeUnitSquareToQuadMatrix(toQuad);
  const fromToUnit = unitToFrom ? invertMatrix3(unitToFrom) : null;
  if (!unitToTo || !fromToUnit) {
    return null;
  }
  return multiplyMatrices(unitToTo, fromToUnit);
}

/** Row-major 3x3 product left * right (apply right first). */
function multiplyMatrices(left: Matrix3, right: Matrix3): Matrix3 {
  const product: number[] = [];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let sum = 0;
      for (let inner = 0; inner < 3; inner += 1) {
        sum += left[row * 3 + inner]! * right[inner * 3 + column]!;
      }
      product.push(sum);
    }
  }
  return product as unknown as Matrix3;
}

/**
 * Removes all scaling, rotation, skew and distortion from an image layer. It
 * becomes an upright rectangle at its native pixel size, centred where it
 * was and snapped to whole pixels. Other kinds are unchanged.
 * @param document - Source document.
 * @param layerId - Layer to reset.
 * @returns Updated document.
 */
export function resetLayerTransform(document: ImageDocument, layerId: LayerId): ImageDocument {
  return updateImageLayer(document, layerId, (layer) => {
    const centre = computeQuadCentroid(layer.cornerQuad);
    const { width, height } = layer.sourceCrop;
    return {
      ...layer,
      cornerQuad: createQuadFromRect({
        x: Math.round(centre.x - width / 2),
        y: Math.round(centre.y - height / 2),
        width,
        height,
      }),
    };
  });
}

/**
 * Applies an updater to every image layer in the document (e.g. a canvas
 * crop shifting all placements).
 * @param document - Source document.
 * @param updateLayerFn - Returns the replacement image layer.
 * @returns Updated document.
 */
export function mapAllImageLayers(document: ImageDocument, updateLayerFn: (layer: ImageLayer) => ImageLayer): ImageDocument {
  return { ...document, layers: document.layers.map((node) => mapImagesInNode(node, updateLayerFn)) };
}

/**
 * Replaces one image layer by id (used by layer crop).
 * @returns Updated document.
 */
export function replaceImageLayer(document: ImageDocument, layerId: LayerId, updateLayerFn: (layer: ImageLayer) => ImageLayer): ImageDocument {
  return updateImageLayer(document, layerId, updateLayerFn);
}
