/**
 * Export dialog: pick PNG, JPG or SVG, plus the JPG background colour and
 * quality. The controls keep their values between openings, so the last
 * choice is the default next time.
 */
import { parseHexColor, type RgbaColor } from "../document/flood-fill";
import { DEFAULT_JPEG_QUALITY } from "../export/jpeg-export";

export type ExportFormat = "png" | "jpg" | "svg";

/** What the user chose. */
export type ExportChoice =
  | { readonly format: "png" }
  | { readonly format: "jpg"; readonly background: RgbaColor; readonly quality: number }
  | { readonly format: "svg" };

export class ExportDialog {
  private readonly formatRadios: HTMLInputElement[];
  private readonly jpegFields: HTMLFieldSetElement;
  private readonly backgroundInput: HTMLInputElement;
  private readonly qualityInput: HTMLInputElement;
  private pendingResolve: ((choice: ExportChoice | null) => void) | null = null;

  /**
   * @param dialog - The <dialog> element from index.html; its parts are found by data-role.
   */
  constructor(private readonly dialog: HTMLDialogElement) {
    this.formatRadios = [...dialog.querySelectorAll<HTMLInputElement>('input[name="export-format"]')];
    this.jpegFields = this.requirePart("jpeg-fields");
    this.backgroundInput = this.requirePart("jpeg-background");
    this.qualityInput = this.requirePart("jpeg-quality");
    if (this.formatRadios.length !== 3) {
      throw new Error("Export dialog needs PNG, JPG and SVG format options.");
    }
    for (const radio of this.formatRadios) {
      radio.addEventListener("change", () => this.refreshJpegFields());
    }
    this.requirePart<HTMLFormElement>("form").addEventListener("submit", (event) => {
      event.preventDefault();
      this.finish(this.readChoice());
    });
    this.requirePart<HTMLButtonElement>("cancel").addEventListener("click", () => this.finish(null));
    // Esc closes the dialog natively; treat it as Cancel.
    dialog.addEventListener("close", () => this.finish(null));
  }

  /**
   * Shows the dialog.
   * @returns The chosen export, or null if cancelled.
   */
  open(): Promise<ExportChoice | null> {
    this.pendingResolve?.(null);
    return new Promise((resolve) => {
      this.pendingResolve = resolve;
      this.refreshJpegFields();
      this.dialog.showModal();
    });
  }

  /** Finds a dialog part by its data-role, failing loudly if index.html lacks it. */
  private requirePart<ElementType extends Element>(role: string): ElementType {
    const part = this.dialog.querySelector(`[data-role="${role}"]`);
    if (!part) {
      throw new Error(`Export dialog is missing [data-role="${role}"]`);
    }
    return part as unknown as ElementType;
  }

  /** @returns The selected format. */
  private getSelectedFormat(): ExportFormat {
    const checkedValue = this.formatRadios.find((radio) => radio.checked)?.value;
    return checkedValue === "jpg" || checkedValue === "svg" ? checkedValue : "png";
  }

  /** JPG options only apply (and are only editable) when JPG is selected. */
  private refreshJpegFields(): void {
    this.jpegFields.disabled = this.getSelectedFormat() !== "jpg";
  }

  /** @returns The choice described by the controls. */
  private readChoice(): ExportChoice {
    const format = this.getSelectedFormat();
    if (format !== "jpg") {
      return { format };
    }
    const typedQuality = Math.round(Number(this.qualityInput.value));
    const quality = Number.isFinite(typedQuality) && this.qualityInput.value.trim() !== "" ? Math.min(100, Math.max(1, typedQuality)) : DEFAULT_JPEG_QUALITY;
    return { format, background: parseHexColor(this.backgroundInput.value), quality };
  }

  /** Resolves the pending open() call and closes the dialog. */
  private finish(choice: ExportChoice | null): void {
    const resolve = this.pendingResolve;
    if (!resolve) {
      return;
    }
    // Cleared first: closing fires "close", which calls back into finish.
    this.pendingResolve = null;
    if (this.dialog.open) {
      this.dialog.close();
    }
    resolve(choice);
  }
}
