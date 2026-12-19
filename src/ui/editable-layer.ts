/**
 * Which layer a pixel tool (painting, clearing, copying…) may work on: the
 * active layer, when it is one visible image layer, and unlocked for tools
 * that change it. Shared so every tool explains a refusal the same way.
 */
import { findLayerById, type ImageDocument, type ImageLayer, type LayerId } from "../document/document-model";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../document/layer-operations";

/** Whether a tool only reads the layer (copy) or changes it (paint, clear, cut, crop). */
export type LayerAccess = "read" | "change";

/**
 * The layer to work on, or why there is none. A text layer refused for a
 * change carries its id, so the caller can offer to convert it to pixels.
 */
export type EditableLayerResult = { readonly layer: ImageLayer } | { readonly refusal: string; readonly textLayerId?: LayerId };

/**
 * @param document - Current document.
 * @param access - "change" also refuses locked layers.
 * @param action - What the user tried, for messages ("paint", "copy the selected area"…).
 * @returns The active image layer, or a message saying why it cannot be used
 *   (for "change", text layers are refused with their id).
 */
export function findEditableImageLayer(document: ImageDocument, access: LayerAccess, action: string): EditableLayerResult {
  const activeLayer = findLayerById(document, document.activeLayerId);
  if (!activeLayer || !isLayerEffectivelyVisible(document, activeLayer.id)) {
    return { refusal: `Select a visible layer to ${action}.` };
  }
  if (activeLayer.kind !== "image") {
    const kindName = activeLayer.kind === "group" ? "a group" : "a colour layer";
    return { refusal: `The active layer is ${kindName}: select one image layer in the Layers panel to ${action}.` };
  }
  if (access === "change" && isLayerEffectivelyLocked(document, activeLayer.id)) {
    return { refusal: `"${activeLayer.name}" is locked.` };
  }
  if (access === "change" && activeLayer.text) {
    // Changing a text layer's pixels would be lost at its next text edit: it must become pixels first.
    return { refusal: `"${activeLayer.name}" is a text layer: convert it to pixels to ${action}.`, textLayerId: activeLayer.id };
  }
  return { layer: activeLayer };
}
