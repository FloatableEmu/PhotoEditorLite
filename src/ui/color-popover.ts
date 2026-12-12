/**
 * The shared colour popover: every colour swatch in the app opens it instead
 * of the system colour dialog, because the system dialog cannot show our own
 * recent colours or palettes.
 *
 * How it connects to the rest of the app: the <input type="color"> elements
 * stay the single source of truth for their colour. The popover only writes
 * the input's value and fires the same "input" and "change" events the
 * system dialog would, so existing listeners (Paint Bucket options, the
 * colour layer's live update and one-step undo, the JPG background) work
 * unchanged. "More colours…" still opens the system dialog on that input.
 *
 * A colour counts as used when an input fires "change" (a finished pick from
 * the popover or the system dialog); live "input" events while dragging in
 * the system dialog are not recorded.
 */
import { confirmDestructiveAction } from "../platform/confirm-dialog";
import {
  addColorToPalette,
  addPalette,
  addRecentColor,
  canAddPalette,
  createNextPaletteName,
  DEFAULT_PALETTE_ID,
  deletePalette,
  EMPTY_RECENT_PLACEHOLDERS,
  getSelectedPalette,
  MAX_PALETTE_COLORS,
  MAX_PALETTE_NAME_LENGTH,
  MAX_PALETTES,
  MIN_PALETTE_COLORS,
  movePaletteColor,
  normalizeHexColor,
  removeColorFromPalette,
  renamePalette,
  replaceColorInPalette,
  resetDefaultPalette,
  selectPalette,
  type ColorLibrary,
  type ColorLibraryState,
} from "./color-library";

/** Commands of the palette "⋯" menu, as written in data-palette-command. */
type PaletteCommand = "new" | "duplicate" | "rename" | "reset" | "delete";
/** Commands of a palette swatch's right-click menu, as written in data-swatch-command. */
type SwatchCommand = "replace" | "remove";

/** Gap between the popover (or its menus) and the anchor or window edge, in CSS pixels. */
const POPOVER_EDGE_MARGIN_PX = 4;

export class ColorPopover {
  /** Input whose colour the popover is choosing; null while closed. */
  private targetInput: HTMLInputElement | null = null;
  /** Element the popover is placed next to. */
  private anchorElement: Element | null = null;
  /** Palette swatch the right-click menu acts on. */
  private menuSwatchIndex = -1;
  /** Palette swatch being dragged to a new position. */
  private draggedSwatchIndex = -1;
  /** Lets the fallback click() of "More colours…" reach the system dialog instead of reopening the popover. */
  private allowNextNativeClick = false;

  private readonly currentSwatch: HTMLElement;
  private readonly hexInput: HTMLInputElement;
  private readonly moreColorsButton: HTMLButtonElement;
  private readonly recentRow: HTMLElement;
  private readonly paletteSelect: HTMLSelectElement;
  private readonly paletteNameInput: HTMLInputElement;
  private readonly paletteMenuButton: HTMLButtonElement;
  private readonly paletteMenu: HTMLElement;
  private readonly paletteGrid: HTMLElement;
  private readonly swatchMenu: HTMLElement;

  /**
   * @param root - The popover element from index.html; its parts are found by data-role.
   * @param library - Recent colours and palettes to show and edit.
   */
  constructor(
    private readonly root: HTMLElement,
    private readonly library: ColorLibrary,
  ) {
    this.currentSwatch = this.requirePart("current");
    this.hexInput = this.requirePart("hex");
    this.moreColorsButton = this.requirePart("more");
    this.recentRow = this.requirePart("recent");
    this.paletteSelect = this.requirePart("palette-select");
    this.paletteNameInput = this.requirePart("palette-name");
    this.paletteMenuButton = this.requirePart("palette-menu-button");
    this.paletteMenu = this.requirePart("palette-menu");
    this.paletteGrid = this.requirePart("palette-swatches");
    this.swatchMenu = this.requirePart("swatch-menu");
    this.paletteNameInput.maxLength = MAX_PALETTE_NAME_LENGTH;

    this.attachPickHandlers();
    this.attachPaletteHandlers();
    this.attachPaletteEditingHandlers();
    this.attachDismissHandlers();
    library.subscribe(() => this.renderIfOpen());
  }

  /**
   * Makes a visible colour input open the popover instead of the system
   * dialog, and records its finished picks as recent colours.
   * @param input - An <input type="color"> the user clicks.
   */
  bindSwatchInput(input: HTMLInputElement): void {
    input.addEventListener("click", (event) => {
      if (this.allowNextNativeClick) {
        this.allowNextNativeClick = false;
        return;
      }
      event.preventDefault();
      if (this.targetInput === input) {
        this.close();
      } else {
        this.open(input, input);
      }
    });
    this.trackInput(input);
  }

  /**
   * Records an input's finished picks as recent colours, for inputs the app
   * opens itself (the hidden colour layer input).
   * @param input - An <input type="color">.
   */
  trackInput(input: HTMLInputElement): void {
    input.addEventListener("change", () => this.library.update((state) => addRecentColor(state, input.value)));
  }

  /**
   * Shows the popover for an input, next to an anchor element.
   * @param input - Input whose colour is being chosen.
   * @param anchor - Element to place the popover under (or above, near the window bottom).
   */
  open(input: HTMLInputElement, anchor: Element): void {
    this.closeMenus();
    this.targetInput = input;
    this.anchorElement = anchor;
    // Inside a modal dialog everything outside it is inert, so the popover must live in the dialog.
    const host = anchor.closest("dialog") ?? document.body;
    if (this.root.parentElement !== host) {
      host.append(this.root);
    }
    this.hexInput.removeAttribute("aria-invalid");
    this.render(this.library.getState());
    this.root.hidden = false;
    this.positionNextToAnchor();
    this.hexInput.focus();
    this.hexInput.select();
  }

  /** Hides the popover without changing any colour. */
  close(): void {
    if (this.root.hidden) {
      return;
    }
    // A name being typed is kept, as if Enter was pressed.
    this.finishRename(true);
    this.closeMenus();
    this.root.hidden = true;
    this.targetInput = null;
    this.anchorElement = null;
  }

  /** @returns True while the popover is showing. */
  isOpen(): boolean {
    return !this.root.hidden;
  }

  /**
   * Chooses a colour: writes it to the target input and fires "input" then
   * "change", exactly like a finished pick in the system dialog.
   * @param color - Colour in any spelling normalizeHexColor accepts.
   */
  private applyColor(color: string): void {
    const input = this.targetInput;
    const normalized = normalizeHexColor(color);
    if (!input || !normalized) {
      return;
    }
    const anchor = this.anchorElement;
    this.close();
    // <input type="color"> values are lower case.
    input.value = normalized.toLowerCase();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    if (anchor instanceof HTMLElement && anchor === input) {
      anchor.focus({ preventScroll: true });
    }
  }

  /** @returns The target input's colour as "#RRGGBB" (white if none). */
  private readCurrentColor(): string {
    return normalizeHexColor(this.targetInput?.value ?? "") ?? "#FFFFFF";
  }

  /** Swatch clicks, the hex box and "More colours…". */
  private attachPickHandlers(): void {
    const pickFromSwatch = (event: MouseEvent): void => {
      const swatch = (event.target as Element).closest<HTMLElement>("[data-color]");
      if (swatch?.dataset.color) {
        this.applyColor(swatch.dataset.color);
      }
    };
    this.recentRow.addEventListener("click", pickFromSwatch);
    this.paletteGrid.addEventListener("click", (event) => {
      if ((event.target as Element).closest('[data-role="add-color"]')) {
        const paletteId = getSelectedPalette(this.library.getState()).id;
        const currentColor = this.readCurrentColor();
        this.library.update((state) => addColorToPalette(state, paletteId, currentColor));
        return;
      }
      pickFromSwatch(event);
    });
    this.hexInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") {
        return;
      }
      event.preventDefault();
      const typedColor = normalizeHexColor(this.hexInput.value);
      if (typedColor) {
        this.applyColor(typedColor);
      } else {
        this.hexInput.setAttribute("aria-invalid", "true");
      }
    });
    this.hexInput.addEventListener("input", () => this.hexInput.removeAttribute("aria-invalid"));
    this.moreColorsButton.addEventListener("click", () => this.openSystemColorDialog());
  }

  /** Opens the system colour dialog on the target input (for exact colours). */
  private openSystemColorDialog(): void {
    const input = this.targetInput;
    if (!input) {
      return;
    }
    this.close();
    try {
      input.showPicker();
    } catch {
      // Older engines: clicking the input opens the dialog too; let that click through.
      this.allowNextNativeClick = true;
      input.click();
      this.allowNextNativeClick = false;
    }
  }

  /** Palette choice and the palette "⋯" menu. */
  private attachPaletteHandlers(): void {
    this.paletteSelect.addEventListener("change", () => {
      const paletteId = this.paletteSelect.value;
      this.library.update((state) => selectPalette(state, paletteId));
    });
    this.paletteMenuButton.addEventListener("click", () => {
      if (this.paletteMenu.hidden) {
        const buttonBounds = this.paletteMenuButton.getBoundingClientRect();
        this.showMenuAt(this.paletteMenu, buttonBounds.right, buttonBounds.bottom, true);
      } else {
        this.closeMenus();
      }
    });
    this.paletteMenu.addEventListener("click", (event) => {
      const command = (event.target as Element).closest<HTMLButtonElement>("[data-palette-command]");
      if (!command || command.disabled) {
        return;
      }
      this.closeMenus();
      void this.runPaletteCommand(command.dataset.paletteCommand as PaletteCommand);
    });
    this.paletteNameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        // Escape here cancels the rename only; it must not close the popover.
        event.stopPropagation();
        this.finishRename(event.key === "Enter");
      }
    });
    this.paletteNameInput.addEventListener("blur", () => this.finishRename(true));
  }

  /**
   * Runs a palette menu command.
   * @param command - Command name from data-palette-command.
   */
  private async runPaletteCommand(command: PaletteCommand): Promise<void> {
    const selectedPalette = getSelectedPalette(this.library.getState());
    switch (command) {
      case "new": {
        const currentColor = this.readCurrentColor();
        this.library.update((state) => addPalette(state, createNextPaletteName(state), [{ hex: currentColor }]));
        this.startRename();
        break;
      }
      case "duplicate":
        this.library.update((state) => addPalette(state, `${selectedPalette.name} copy`, selectedPalette.colors));
        this.startRename();
        break;
      case "rename":
        this.startRename();
        break;
      case "reset":
        if (await confirmDestructiveAction("Put the default palette's original 10 colours back?", "Reset palette")) {
          this.library.update(resetDefaultPalette);
        }
        break;
      case "delete":
        if (await confirmDestructiveAction(`Delete the palette "${selectedPalette.name}"? This cannot be undone.`, "Delete palette")) {
          this.library.update((state) => deletePalette(state, selectedPalette.id));
        }
        break;
    }
  }

  /** Swaps the palette dropdown for a name box. */
  private startRename(): void {
    if (!this.isOpen()) {
      return;
    }
    this.paletteNameInput.value = getSelectedPalette(this.library.getState()).name;
    this.paletteSelect.hidden = true;
    this.paletteNameInput.hidden = false;
    this.paletteNameInput.focus();
    this.paletteNameInput.select();
  }

  /**
   * Ends a rename started by startRename.
   * @param keepName - True saves the typed name; false discards it.
   */
  private finishRename(keepName: boolean): void {
    if (this.paletteNameInput.hidden) {
      return;
    }
    // Hidden first: hiding a focused input fires "blur", which calls back in here.
    this.paletteNameInput.hidden = true;
    this.paletteSelect.hidden = false;
    if (keepName) {
      const paletteId = getSelectedPalette(this.library.getState()).id;
      const typedName = this.paletteNameInput.value;
      this.library.update((state) => renamePalette(state, paletteId, typedName));
    }
  }

  /** Right-click Replace / Remove on palette swatches, and drag to reorder. */
  private attachPaletteEditingHandlers(): void {
    this.paletteGrid.addEventListener("contextmenu", (event) => {
      const swatch = (event.target as Element).closest<HTMLElement>("[data-swatch-index]");
      event.preventDefault();
      if (!swatch) {
        return;
      }
      this.menuSwatchIndex = Number(swatch.dataset.swatchIndex);
      const paletteSize = getSelectedPalette(this.library.getState()).colors.length;
      this.setCommandEnabled(this.swatchMenu, "[data-swatch-command=\"remove\"]", paletteSize > MIN_PALETTE_COLORS, "A palette needs at least one colour");
      this.closeMenus();
      this.showMenuAt(this.swatchMenu, event.clientX, event.clientY, false);
    });
    this.swatchMenu.addEventListener("click", (event) => {
      const command = (event.target as Element).closest<HTMLButtonElement>("[data-swatch-command]");
      if (!command || command.disabled) {
        return;
      }
      this.closeMenus();
      this.runSwatchCommand(command.dataset.swatchCommand as SwatchCommand, this.menuSwatchIndex);
    });
    this.paletteGrid.addEventListener("dragstart", (event) => {
      const swatch = (event.target as Element).closest<HTMLElement>("[data-swatch-index]");
      if (!swatch || !event.dataTransfer) {
        return;
      }
      this.draggedSwatchIndex = Number(swatch.dataset.swatchIndex);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", swatch.dataset.color ?? "");
    });
    this.paletteGrid.addEventListener("dragover", (event) => {
      if (this.draggedSwatchIndex >= 0 && (event.target as Element).closest("[data-swatch-index]")) {
        event.preventDefault();
      }
    });
    this.paletteGrid.addEventListener("drop", (event) => {
      const swatch = (event.target as Element).closest<HTMLElement>("[data-swatch-index]");
      const fromIndex = this.draggedSwatchIndex;
      this.draggedSwatchIndex = -1;
      if (!swatch || fromIndex < 0) {
        return;
      }
      event.preventDefault();
      const paletteId = getSelectedPalette(this.library.getState()).id;
      const toIndex = Number(swatch.dataset.swatchIndex);
      this.library.update((state) => movePaletteColor(state, paletteId, fromIndex, toIndex));
    });
    this.paletteGrid.addEventListener("dragend", () => {
      this.draggedSwatchIndex = -1;
    });
  }

  /**
   * Runs a swatch menu command on the selected palette.
   * @param command - Command name from data-swatch-command.
   * @param swatchIndex - Swatch the menu was opened on.
   */
  private runSwatchCommand(command: SwatchCommand, swatchIndex: number): void {
    const paletteId = getSelectedPalette(this.library.getState()).id;
    if (command === "replace") {
      const currentColor = this.readCurrentColor();
      this.library.update((state) => replaceColorInPalette(state, paletteId, swatchIndex, currentColor));
    } else {
      this.library.update((state) => removeColorFromPalette(state, paletteId, swatchIndex));
    }
  }

  /** Outside clicks and Escape close the popover; keys typed inside it never reach app shortcuts. */
  private attachDismissHandlers(): void {
    window.addEventListener(
      "pointerdown",
      (event) => {
        const target = event.target as Node;
        if (!this.isOpen()) {
          return;
        }
        // The menu button toggles its own menu on click.
        const insideMenus = this.paletteMenu.contains(target) || this.swatchMenu.contains(target) || this.paletteMenuButton.contains(target);
        if (!insideMenus) {
          this.closeMenus();
        }
        // The target input handles its own click (it toggles the popover).
        if (!this.root.contains(target) && target !== this.targetInput) {
          this.close();
        }
      },
      true,
    );
    // Capture phase: Escape must close the popover before a modal dialog treats it as Cancel.
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.isOpen()) {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!this.paletteMenu.hidden || !this.swatchMenu.hidden) {
            this.closeMenus();
          } else {
            this.close();
          }
        }
      },
      true,
    );
    // Typing in the hex box or pressing Delete on a swatch must not run app shortcuts (like deleting a layer).
    this.root.addEventListener("keydown", (event) => event.stopPropagation());
    window.addEventListener("resize", () => this.close());
  }

  /** Re-renders after a library change while the popover is showing. */
  private renderIfOpen(): void {
    if (this.isOpen()) {
      this.render(this.library.getState());
    }
  }

  /**
   * Draws everything from the library state and the target input's colour.
   * @param state - Library state to show.
   */
  private render(state: ColorLibraryState): void {
    const currentColor = this.readCurrentColor();
    this.currentSwatch.style.background = currentColor;
    this.currentSwatch.title = `Current colour ${currentColor}`;
    if (document.activeElement !== this.hexInput) {
      this.hexInput.value = currentColor;
    }
    this.renderRecentColors(state);
    this.renderPaletteChoice(state);
    this.renderPaletteSwatches(state);
    this.renderPaletteMenu(state);
  }

  /** Recent row: newest on the left; white and black until a colour has been used. */
  private renderRecentColors(state: ColorLibraryState): void {
    const colors = state.recentColors.length > 0 ? state.recentColors : EMPTY_RECENT_PLACEHOLDERS;
    this.recentRow.replaceChildren(...colors.map((color) => createSwatchButton(color, color)));
  }

  /** Palette dropdown, one option per palette. */
  private renderPaletteChoice(state: ColorLibraryState): void {
    const selectedPalette = getSelectedPalette(state);
    this.paletteSelect.replaceChildren(
      ...state.palettes.map((palette) => {
        const option = document.createElement("option");
        option.value = palette.id;
        option.textContent = palette.name;
        return option;
      }),
    );
    this.paletteSelect.value = selectedPalette.id;
  }

  /** Selected palette's swatches (draggable), then the "+" slot while there is room. */
  private renderPaletteSwatches(state: ColorLibraryState): void {
    const palette = getSelectedPalette(state);
    const swatchButtons = palette.colors.map((swatch, index) => {
      const button = createSwatchButton(swatch.hex, swatch.name ? `${swatch.name} ${swatch.hex}` : swatch.hex);
      button.dataset.swatchIndex = String(index);
      button.draggable = true;
      return button;
    });
    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.className = "color-swatch-add";
    addButton.dataset.role = "add-color";
    addButton.textContent = "+";
    const isFull = palette.colors.length >= MAX_PALETTE_COLORS;
    addButton.disabled = isFull;
    addButton.title = isFull ? `A palette holds up to ${MAX_PALETTE_COLORS} colours` : `Add the current colour (${this.readCurrentColor()})`;
    addButton.setAttribute("aria-label", addButton.title);
    this.paletteGrid.replaceChildren(...swatchButtons, addButton);
  }

  /** Enables only the palette commands that apply to the selected palette. */
  private renderPaletteMenu(state: ColorLibraryState): void {
    const isDefault = getSelectedPalette(state).id === DEFAULT_PALETTE_ID;
    const roomForPalette = canAddPalette(state);
    const limitReason = `Up to ${MAX_PALETTES} palettes; delete one first`;
    this.setCommandEnabled(this.paletteMenu, '[data-palette-command="new"]', roomForPalette, limitReason);
    this.setCommandEnabled(this.paletteMenu, '[data-palette-command="duplicate"]', roomForPalette, limitReason);
    this.setCommandEnabled(this.paletteMenu, '[data-palette-command="reset"]', isDefault, "Only the default palette can be reset");
    this.setCommandEnabled(this.paletteMenu, '[data-palette-command="delete"]', !isDefault, "The default palette cannot be deleted");
  }

  /**
   * Enables or disables one menu command, explaining why in its tooltip.
   * @param menu - Menu holding the command.
   * @param selector - Selector of the command button.
   * @param enabled - Whether the command can run.
   * @param disabledReason - Tooltip while disabled.
   */
  private setCommandEnabled(menu: HTMLElement, selector: string, enabled: boolean, disabledReason: string): void {
    const commandButton = menu.querySelector<HTMLButtonElement>(selector);
    if (commandButton) {
      commandButton.disabled = !enabled;
      commandButton.title = enabled ? "" : disabledReason;
    }
  }

  /**
   * Shows a menu at a point, kept inside the window.
   * @param menu - Menu element (position: fixed).
   * @param clientX - Horizontal position in CSS pixels.
   * @param clientY - Vertical position in CSS pixels.
   * @param alignRight - True puts the menu's right edge at clientX.
   */
  private showMenuAt(menu: HTMLElement, clientX: number, clientY: number, alignRight: boolean): void {
    menu.hidden = false;
    const menuBounds = menu.getBoundingClientRect();
    const preferredLeft = alignRight ? clientX - menuBounds.width : clientX;
    menu.style.left = `${clampToWindow(preferredLeft, menuBounds.width, window.innerWidth)}px`;
    menu.style.top = `${clampToWindow(clientY, menuBounds.height, window.innerHeight)}px`;
  }

  /** Hides the palette and swatch menus. */
  private closeMenus(): void {
    this.paletteMenu.hidden = true;
    this.swatchMenu.hidden = true;
  }

  /** Places the popover under its anchor, or above it when there is no room below. */
  private positionNextToAnchor(): void {
    if (!this.anchorElement) {
      return;
    }
    const anchorBounds = this.anchorElement.getBoundingClientRect();
    const popoverBounds = this.root.getBoundingClientRect();
    const spaceBelow = window.innerHeight - anchorBounds.bottom - POPOVER_EDGE_MARGIN_PX;
    const preferredTop =
      spaceBelow >= popoverBounds.height ? anchorBounds.bottom + POPOVER_EDGE_MARGIN_PX : anchorBounds.top - popoverBounds.height - POPOVER_EDGE_MARGIN_PX;
    this.root.style.left = `${clampToWindow(anchorBounds.left, popoverBounds.width, window.innerWidth)}px`;
    this.root.style.top = `${clampToWindow(preferredTop, popoverBounds.height, window.innerHeight)}px`;
  }

  /** Finds a popover part by its data-role, failing loudly if index.html lacks it. */
  private requirePart<ElementType extends Element>(role: string): ElementType {
    const part = this.root.querySelector(`[data-role="${role}"]`);
    if (!part) {
      throw new Error(`Colour popover is missing [data-role="${role}"]`);
    }
    return part as unknown as ElementType;
  }
}

/**
 * Builds one clickable colour swatch.
 * @param color - "#RRGGBB".
 * @param label - Tooltip and accessible name.
 * @returns The button.
 */
function createSwatchButton(color: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "color-swatch-button";
  button.dataset.color = color;
  button.style.background = color;
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
}

/**
 * Keeps a box inside the window along one axis.
 * @param start - Preferred start position.
 * @param size - Box size along the axis.
 * @param windowSize - Window size along the axis.
 * @returns The adjusted start position.
 */
function clampToWindow(start: number, size: number, windowSize: number): number {
  const maximumStart = windowSize - size - POPOVER_EDGE_MARGIN_PX;
  return Math.max(POPOVER_EDGE_MARGIN_PX, Math.min(start, maximumStart));
}
