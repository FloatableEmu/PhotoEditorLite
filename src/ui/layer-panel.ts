/**
 * Layer list and per-layer controls. The list shows the top of the stack
 * first, matching Photoshop. The DOM is rebuilt only when something the list
 * displays changes, not on every layer move.
 */
import type { ChangeOptions, DocumentStore } from "../document/document-store";
import { findLayerById, type ImageDocument } from "../document/document-model";
import {
  moveLayerInStack,
  removeLayer,
  setActiveLayer,
  setLayerOpacity,
  setLayerVisibility,
} from "../document/layer-operations";

/** Elements the panel manages. */
export interface LayerPanelElements {
  readonly layerList: HTMLOListElement;
  readonly opacitySlider: HTMLInputElement;
  readonly moveUpButton: HTMLButtonElement;
  readonly moveDownButton: HTMLButtonElement;
  readonly deleteButton: HTMLButtonElement;
}

export class LayerPanel {
  private renderedSignature = "";
  /** Increments per opacity slider gesture so each drag is one undo step. */
  private opacityGestureSequence = 0;

  /**
   * @param elements - Panel DOM elements.
   * @param store - Document store to read and edit.
   */
  constructor(
    private readonly elements: LayerPanelElements,
    private readonly store: DocumentStore,
  ) {
    this.attachControlHandlers();
  }

  /**
   * Updates the panel for the given document.
   * @param document - Current document.
   */
  render(document: ImageDocument): void {
    const signature = buildListSignature(document);
    if (signature !== this.renderedSignature) {
      this.renderedSignature = signature;
      this.rebuildList(document);
    }
    this.syncControls(document);
  }

  /** Rebuilds the list items, top of stack first. */
  private rebuildList(document: ImageDocument): void {
    const listItems = document.layers
      .slice()
      .reverse()
      .map((layer) => {
        const listItem = window.document.createElement("li");
        listItem.className = layer.id === document.activeLayerId ? "layer-item active" : "layer-item";
        listItem.dataset.layerId = layer.id;

        const visibilityToggle = window.document.createElement("button");
        visibilityToggle.type = "button";
        visibilityToggle.className = "visibility-toggle";
        visibilityToggle.textContent = layer.visible ? "👁" : "–";
        visibilityToggle.title = layer.visible ? "Hide layer" : "Show layer";
        visibilityToggle.dataset.toggleVisibility = layer.id;

        const nameLabel = window.document.createElement("span");
        nameLabel.className = "layer-name";
        // textContent (never innerHTML): file names are untrusted input.
        nameLabel.textContent = layer.name;
        nameLabel.title = layer.name;

        listItem.append(visibilityToggle, nameLabel);
        return listItem;
      });
    this.elements.layerList.replaceChildren(...listItems);
  }

  /** Enables buttons and mirrors the active layer's opacity in the slider. */
  private syncControls(document: ImageDocument): void {
    const activeLayer = findLayerById(document, document.activeLayerId);
    const activeIndex = activeLayer ? document.layers.indexOf(activeLayer) : -1;
    this.elements.opacitySlider.disabled = !activeLayer;
    this.elements.deleteButton.disabled = !activeLayer;
    this.elements.moveUpButton.disabled = !activeLayer || activeIndex === document.layers.length - 1;
    this.elements.moveDownButton.disabled = !activeLayer || activeIndex === 0;
    const sliderValue = String(Math.round((activeLayer?.opacity ?? 1) * 100));
    if (this.elements.opacitySlider.value !== sliderValue) {
      this.elements.opacitySlider.value = sliderValue;
    }
  }

  /** Wires list clicks, the opacity slider and the stack buttons. */
  private attachControlHandlers(): void {
    const { layerList, opacitySlider, moveUpButton, moveDownButton } = this.elements;
    layerList.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const toggledLayerId = target.closest<HTMLElement>("[data-toggle-visibility]")?.dataset.toggleVisibility;
      if (toggledLayerId) {
        const layer = findLayerById(this.store.getDocument(), toggledLayerId);
        if (layer) {
          this.store.applyChange((document) => setLayerVisibility(document, toggledLayerId, !layer.visible));
        }
        return;
      }
      const clickedLayerId = target.closest<HTMLElement>("[data-layer-id]")?.dataset.layerId;
      if (clickedLayerId) {
        // Selecting is not an undo step of its own.
        this.store.applyChange((document) => setActiveLayer(document, clickedLayerId), { recordHistory: false });
      }
    });
    opacitySlider.addEventListener("input", () => {
      // One slider drag = one undo step; "change" fires on release and starts a new gesture.
      this.applyToActiveLayer((document, layerId) => setLayerOpacity(document, layerId, Number(opacitySlider.value) / 100), {
        coalesceKey: `opacity-${this.opacityGestureSequence}`,
      });
    });
    opacitySlider.addEventListener("change", () => {
      this.opacityGestureSequence += 1;
    });
    moveUpButton.addEventListener("click", () => this.applyToActiveLayer((document, layerId) => moveLayerInStack(document, layerId, 1)));
    moveDownButton.addEventListener("click", () => this.applyToActiveLayer((document, layerId) => moveLayerInStack(document, layerId, -1)));
    this.elements.deleteButton.addEventListener("click", () => this.deleteActiveLayer());
  }

  /** Deletes the active layer, if any. */
  deleteActiveLayer(): void {
    this.applyToActiveLayer((document, layerId) => removeLayer(document, layerId));
  }

  /** Runs an operation on the active layer when one is selected. */
  private applyToActiveLayer(
    operation: (document: ImageDocument, layerId: string) => ImageDocument,
    options: ChangeOptions = {},
  ): void {
    this.store.applyChange((document) => (document.activeLayerId ? operation(document, document.activeLayerId) : document), options);
  }
}

/**
 * Captures exactly what the list displays, so position-only changes (dragging)
 * do not rebuild the DOM.
 */
function buildListSignature(document: ImageDocument): string {
  const layerPart = document.layers.map((layer) => `${layer.id}|${layer.visible ? 1 : 0}|${layer.name}`).join("\n");
  return `${document.activeLayerId ?? ""}\n${layerPart}`;
}
