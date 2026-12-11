/**
 * Canvas Size dialog, opened from the Crop tool. Offers two ways to resize
 * the canvas:
 * - Crop to visible content: trims (or grows) the canvas to the outermost
 *   non-transparent pixels of all visible layers.
 * - Pixel size: an exact width and height, optionally linked to keep the
 *   current canvas aspect ratio, with a 3×3 anchor choosing which part of
 *   the canvas stays put.
 *
 * The dialog only computes a rectangle in current document pixels; the caller
 * applies it with cropCanvasToRect so the change is one undo step.
 */
import type { Rect } from "../document/geometry";
import type { ImageDocument } from "../document/document-model";
import {
  MAX_CANVAS_EDGE_PX,
  computeCanvasRectForSize,
  computeLinkedDimension,
  type CanvasAnchor,
} from "../document/crop-operations";

type CanvasSizeMode = "visible" | "pixels";

/** Anchor positions in reading order, matching the 3×3 grid buttons. */
const ANCHOR_STEPS: readonly (0 | 0.5 | 1)[] = [0, 0.5, 1];
const CENTRE_ANCHOR: CanvasAnchor = { horizontal: 0.5, vertical: 0.5 };

/** Everything needed to answer one opening of the dialog. */
interface DialogSession {
  readonly document: ImageDocument;
  readonly visibleBounds: Rect | null;
  readonly resolve: (cropRect: Rect | null) => void;
}

export class CanvasSizeDialog {
  private readonly currentSizeLabel: HTMLElement;
  private readonly visibleModeRadio: HTMLInputElement;
  private readonly pixelModeRadio: HTMLInputElement;
  private readonly visibleResultLabel: HTMLElement;
  private readonly pixelFields: HTMLFieldSetElement;
  private readonly widthInput: HTMLInputElement;
  private readonly heightInput: HTMLInputElement;
  private readonly linkButton: HTMLButtonElement;
  private readonly anchorGrid: HTMLElement;
  private readonly applyButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private isLinked = true;
  private anchor: CanvasAnchor = CENTRE_ANCHOR;
  private session: DialogSession | null = null;

  /**
   * @param dialog - The <dialog> element from index.html; its parts are found by data-role.
   */
  constructor(private readonly dialog: HTMLDialogElement) {
    this.currentSizeLabel = this.requirePart("current-size");
    this.visibleModeRadio = this.requirePart("mode-visible");
    this.pixelModeRadio = this.requirePart("mode-pixels");
    this.visibleResultLabel = this.requirePart("visible-result");
    this.pixelFields = this.requirePart("pixel-fields");
    this.widthInput = this.requirePart("width");
    this.heightInput = this.requirePart("height");
    this.linkButton = this.requirePart("link");
    this.anchorGrid = this.requirePart("anchor-grid");
    this.applyButton = this.requirePart("apply");
    this.cancelButton = this.requirePart("cancel");
    this.buildAnchorGrid();
    this.attachHandlers();
    this.setLinked(true);
  }

  /**
   * Shows the dialog for the given document.
   * @param document - Current document (its size is the "linked" reference).
   * @param visibleBounds - Bounds of visible content, or null when nothing is visible.
   * @returns The new canvas rectangle in current document pixels, or null if cancelled.
   */
  open(document: ImageDocument, visibleBounds: Rect | null): Promise<Rect | null> {
    this.session?.resolve(null);
    return new Promise((resolve) => {
      this.session = { document, visibleBounds, resolve };
      this.currentSizeLabel.textContent = formatSize(document.widthPx, document.heightPx);
      this.visibleModeRadio.disabled = visibleBounds === null;
      this.visibleResultLabel.textContent = visibleBounds
        ? `Result: ${formatSize(visibleBounds.width, visibleBounds.height)}`
        : "Nothing visible to crop to.";
      this.setMode(visibleBounds ? "visible" : "pixels");
      this.widthInput.value = String(document.widthPx);
      this.heightInput.value = String(document.heightPx);
      this.setAnchor(CENTRE_ANCHOR);
      this.refreshApplyButton();
      this.dialog.showModal();
    });
  }

  /** Finds a dialog part by its data-role, failing loudly if index.html lacks it. */
  private requirePart<ElementType extends Element>(role: string): ElementType {
    const part = this.dialog.querySelector(`[data-role="${role}"]`);
    if (!part) {
      throw new Error(`Canvas size dialog is missing [data-role="${role}"]`);
    }
    return part as unknown as ElementType;
  }

  /** Creates the nine anchor buttons (top-left … bottom-right). */
  private buildAnchorGrid(): void {
    for (const vertical of ANCHOR_STEPS) {
      for (const horizontal of ANCHOR_STEPS) {
        const anchorButton = window.document.createElement("button");
        anchorButton.type = "button";
        anchorButton.dataset.anchorHorizontal = String(horizontal);
        anchorButton.dataset.anchorVertical = String(vertical);
        anchorButton.title = "Keep this part of the canvas in place";
        anchorButton.addEventListener("click", () => this.setAnchor({ horizontal, vertical }));
        this.anchorGrid.appendChild(anchorButton);
      }
    }
  }

  /** Wires mode radios, size inputs, the link toggle, Apply (button or Enter) and Cancel/Esc. */
  private attachHandlers(): void {
    this.visibleModeRadio.addEventListener("change", () => this.setMode("visible"));
    this.pixelModeRadio.addEventListener("change", () => this.setMode("pixels"));
    this.widthInput.addEventListener("input", () => this.handleDimensionEdited("width"));
    this.heightInput.addEventListener("input", () => this.handleDimensionEdited("height"));
    this.linkButton.addEventListener("click", () => this.setLinked(!this.isLinked));
    // Apply is the form's submit button, so Enter in a size field applies too.
    this.requirePart<HTMLFormElement>("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const cropRect = this.computeResultRect();
      if (cropRect) {
        this.finish(cropRect);
      }
    });
    this.cancelButton.addEventListener("click", () => this.finish(null));
    // Esc closes the dialog natively; treat it as Cancel.
    this.dialog.addEventListener("close", () => this.finish(null));
  }

  /**
   * Resolves the pending open() call and closes the dialog.
   * @param cropRect - Rectangle to apply, or null for cancel.
   */
  private finish(cropRect: Rect | null): void {
    const session = this.session;
    if (!session) {
      return;
    }
    // Cleared first: closing fires "close", which calls back into finish.
    this.session = null;
    if (this.dialog.open) {
      this.dialog.close();
    }
    session.resolve(cropRect);
  }

  /** Switches between the two modes; pixel fields are only editable in pixel mode. */
  private setMode(mode: CanvasSizeMode): void {
    this.visibleModeRadio.checked = mode === "visible";
    this.pixelModeRadio.checked = mode === "pixels";
    this.pixelFields.disabled = mode !== "pixels";
    this.refreshApplyButton();
  }

  /** Turns the aspect-ratio link on or off. Turning it on re-derives height from width. */
  private setLinked(linked: boolean): void {
    this.isLinked = linked;
    this.linkButton.setAttribute("aria-pressed", String(linked));
    this.linkButton.classList.toggle("selected", linked);
    if (linked) {
      this.handleDimensionEdited("width");
    }
  }

  /** Marks the chosen anchor in the grid. */
  private setAnchor(anchor: CanvasAnchor): void {
    this.anchor = anchor;
    for (const anchorButton of this.anchorGrid.querySelectorAll<HTMLButtonElement>("button")) {
      const isChosen =
        Number(anchorButton.dataset.anchorHorizontal) === anchor.horizontal &&
        Number(anchorButton.dataset.anchorVertical) === anchor.vertical;
      anchorButton.classList.toggle("selected", isChosen);
      anchorButton.setAttribute("aria-pressed", String(isChosen));
    }
  }

  /**
   * With "linked" on, updates the other dimension to keep the current canvas
   * aspect ratio (always relative to the canvas, so rounding never drifts).
   * @param editedAxis - Which input the user changed.
   */
  private handleDimensionEdited(editedAxis: "width" | "height"): void {
    const session = this.session;
    if (session && this.isLinked) {
      const { widthPx, heightPx } = session.document;
      if (editedAxis === "width") {
        const typedWidth = readPixelValue(this.widthInput);
        if (typedWidth !== null) {
          this.heightInput.value = String(computeLinkedDimension(typedWidth, widthPx, heightPx));
        }
      } else {
        const typedHeight = readPixelValue(this.heightInput);
        if (typedHeight !== null) {
          this.widthInput.value = String(computeLinkedDimension(typedHeight, heightPx, widthPx));
        }
      }
    }
    this.refreshApplyButton();
  }

  /** Apply is only enabled when the current mode can produce a valid canvas. */
  private refreshApplyButton(): void {
    this.applyButton.disabled = this.computeResultRect() === null;
  }

  /** @returns The canvas rectangle the current choices describe, or null if invalid. */
  private computeResultRect(): Rect | null {
    const session = this.session;
    if (!session) {
      return null;
    }
    if (this.visibleModeRadio.checked) {
      return session.visibleBounds;
    }
    const width = readPixelValue(this.widthInput);
    const height = readPixelValue(this.heightInput);
    if (width === null || height === null) {
      return null;
    }
    return computeCanvasRectForSize(session.document, width, height, this.anchor);
  }
}

/**
 * Reads a whole-pixel size from a number input.
 * @param input - Width or height field.
 * @returns The value, or null unless it is a whole number from 1 to MAX_CANVAS_EDGE_PX.
 */
function readPixelValue(input: HTMLInputElement): number | null {
  const value = Number(input.value);
  const isValid = input.value.trim() !== "" && Number.isInteger(value) && value >= 1 && value <= MAX_CANVAS_EDGE_PX;
  return isValid ? value : null;
}

/** @returns "W × H px". */
function formatSize(width: number, height: number): string {
  return `${width} × ${height} px`;
}
