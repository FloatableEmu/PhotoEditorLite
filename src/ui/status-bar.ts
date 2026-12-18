/**
 * Footer showing document size, zoom, layer count, pixel memory, the
 * latest message, and what the mouse wheel currently does. Messages replace alert() popups.
 */
import type { ImageDocument } from "../document/document-model";
import type { ViewTransform } from "../render/view-transform";
import { countDrawableLayers } from "../document/layer-operations";
import type { WheelMode } from "./app-settings";

/** Layer pixel memory above which the status bar shows a warning (1 GiB). */
export const PIXEL_MEMORY_WARNING_BYTES = 1024 ** 3;

export type StatusMessageKind = "info" | "warning" | "error";

export class StatusBar {
  private readonly summaryElement: HTMLSpanElement;
  private readonly memoryElement: HTMLSpanElement;
  private readonly messageElement: HTMLSpanElement;
  /** Shows the wheel mode; clicking it switches the mode. */
  private readonly wheelModeButton: HTMLButtonElement;

  /**
   * @param container - Footer element to fill.
   */
  constructor(container: HTMLElement) {
    this.summaryElement = window.document.createElement("span");
    this.memoryElement = window.document.createElement("span");
    this.messageElement = window.document.createElement("span");
    this.messageElement.setAttribute("role", "status");
    this.wheelModeButton = window.document.createElement("button");
    this.wheelModeButton.type = "button";
    this.wheelModeButton.className = "wheel-mode-indicator";
    container.replaceChildren(this.summaryElement, this.memoryElement, this.messageElement, this.wheelModeButton);
  }

  /**
   * Shows what the plain mouse wheel / two-finger swipe does.
   * @param mode - Current wheel mode.
   * @param hotkeyLabel - The switch hotkey as shown to the user ("None" when unset).
   */
  showWheelMode(mode: WheelMode, hotkeyLabel: string): void {
    this.wheelModeButton.textContent = mode === "pan" ? "Wheel: Pan" : "Wheel: Zoom";
    this.wheelModeButton.dataset.wheelMode = mode;
    const hotkeyHint = hotkeyLabel === "None" ? "set a hotkey in Settings" : `hotkey ${hotkeyLabel}`;
    this.wheelModeButton.title = `Mouse wheel and two-finger swipe ${mode === "pan" ? "pan" : "zoom"}. Click to switch (${hotkeyHint}).`;
  }

  /**
   * @param handler - Called when the wheel mode indicator is clicked.
   */
  onWheelModeClick(handler: () => void): void {
    this.wheelModeButton.addEventListener("click", handler);
  }

  /**
   * Refreshes the document summary.
   * @param document - Current document.
   * @param view - Current view.
   * @param pixelMemoryBytes - Bytes held by layer textures.
   */
  update(document: ImageDocument, view: ViewTransform, pixelMemoryBytes: number): void {
    const zoomPercent = Math.round(view.zoom * 1000) / 10;
    // Groups are containers, so only layers that draw something are counted.
    const layerCount = countDrawableLayers(document);
    const layerLabel = layerCount === 1 ? "layer" : "layers";
    const selectionLabel = document.selection
      ? ` · Selection ${document.selection.bounds.width} × ${document.selection.bounds.height} px`
      : "";
    this.summaryElement.textContent = `${document.widthPx} × ${document.heightPx} px · ${zoomPercent}% · ${layerCount} ${layerLabel}${selectionLabel}`;
    const memoryMegabytes = (pixelMemoryBytes / 1024 ** 2).toFixed(1);
    this.memoryElement.textContent = `Image memory: ${memoryMegabytes} MB`;
    this.memoryElement.className = pixelMemoryBytes > PIXEL_MEMORY_WARNING_BYTES ? "warning" : "";
  }

  /**
   * Shows a message until the next one replaces it.
   * @param message - Text to show.
   * @param kind - Severity; warnings and errors are highlighted.
   */
  showMessage(message: string, kind: StatusMessageKind = "info"): void {
    this.messageElement.textContent = message;
    this.messageElement.className = kind === "info" ? "" : "warning";
    if (kind === "error") {
      console.error(message);
    }
  }
}
