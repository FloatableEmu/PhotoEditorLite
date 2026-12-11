import type { ImageLayer, LayerNode } from "../../src/document/document-model";

/**
 * Narrows a layer node to an image layer, failing the test otherwise.
 * @param node - Node to check.
 * @returns The same node, typed as an image layer.
 */
export function asImageLayer(node: LayerNode | undefined): ImageLayer {
  if (node?.kind !== "image") {
    throw new Error(`Expected an image layer, got ${node?.kind ?? "nothing"}`);
  }
  return node;
}
