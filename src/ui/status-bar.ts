/**
 * Footer showing document size, zoom, layer count, pixel memory and the
 * latest message. Messages replace alert() popups.
 */
import type { ImageDocument } from "../document/document-model";
import type { ViewTransform } from "../render/view-transform";
import { countDrawableLayers } from "../document/layer-operations";

/** Layer pixel memory above which the status bar shows a warning (1 GiB). */
export const PIXEL_MEMORY_WARNING_BYTES = 1024 ** 3;

export type StatusMessageKind = "info" | "warning" | "error";

export class StatusBar {
  private readonly summaryElement: HTMLSpanElement;
  private readonly memoryElement: HTMLSpanElement;
  private readonly messageElement: HTMLSpanElement;

  /**
   * @param container - Footer element to fill.
   */
  constructor(container: HTMLElement) {
    this.summaryElement = window.document.createElement("span");
    this.memoryElement = window.document.createElement("span");
    this.messageElement = window.document.createElement("span");
    this.messageElement.setAttribute("role", "status");
    container.replaceChildren(this.summaryElement, this.memoryElement, this.messageElement);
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
