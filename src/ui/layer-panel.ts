/**
 * Layer list and per-layer controls. The list shows the top of the stack
 * first, matching Photoshop; group members are indented under their group.
 * The DOM is rebuilt only when something the list displays changes, not on
 * every layer move.
 *
 * The panel also owns the layer menu (the "⋯" button and right-click):
 * new blank / colour layer, change colour, lock, group, ungroup and delete.
 * Commands that need pixels (a new blank layer) or other UI (the fill colour)
 * are delegated to the app through LayerPanelHooks.
 */
import type { ChangeOptions, DocumentStore } from "../document/document-store";
import { findLayerById, findLayerWithAncestors, type ImageDocument, type LayerId, type LayerNode } from "../document/document-model";
import {
  createNextLayerName,
  groupLayers,
  isLayerDeletionBlocked,
  isLayerEffectivelyLocked,
  listLayersTopFirst,
  moveLayerInStack,
  removeLayer,
  resolveMergeSelection,
  setActiveLayer,
  setColorLayerColor,
  setLayerLocked,
  setLayerOpacity,
  setLayerVisibility,
  ungroupLayer,
} from "../document/layer-operations";
import { formatHexColor, parseHexColor } from "../document/flood-fill";

/** Elements the panel manages. */
export interface LayerPanelElements {
  readonly layerList: HTMLOListElement;
  readonly opacitySlider: HTMLInputElement;
  readonly moveUpButton: HTMLButtonElement;
  readonly moveDownButton: HTMLButtonElement;
  readonly deleteButton: HTMLButtonElement;
  /** Merges the selected layers, or the active layer down. */
  readonly mergeButton: HTMLButtonElement;
  /** "⋯" button that opens the layer menu. */
  readonly menuButton: HTMLButtonElement;
  /** Menu holding one button per command (data-layer-command). */
  readonly menu: HTMLElement;
  /** Hidden colour input edited by "Change colour…" through the colour popover. */
  readonly colorInput: HTMLInputElement;
}

/** What the panel asks the app to do. */
export interface LayerPanelHooks {
  /** Adds a transparent, canvas-sized image layer above the active layer. */
  readonly createBlankLayer: () => void;
  /** Adds a colour layer above the active layer. */
  readonly createColorLayer: () => void;
  /** Merges the given selection (see resolveMergeSelection) into one image layer. */
  readonly mergeLayers: (selectedIds: readonly LayerId[]) => void;
  /** Explains why a command did nothing. */
  readonly showMessage: (message: string) => void;
  /**
   * Opens the shared colour popover on the hidden colour input, placed next to an anchor.
   * The popover fires "input" and "change" on the input like the system picker would.
   */
  readonly openColorChooser: (input: HTMLInputElement, anchor: Element) => void;
  /** Turns a text layer into plain pixels (its text can no longer be edited). */
  readonly convertTextToPixels: (layerId: LayerId) => void;
}

/** Commands of the layer menu, as written in data-layer-command. */
type LayerMenuCommand =
  | "new-blank"
  | "new-color"
  | "change-color"
  | "convert-to-pixels"
  | "toggle-lock"
  | "group"
  | "ungroup"
  | "merge"
  | "delete";

/** Gap between the menu and the edge of the window, in CSS pixels. */
const MENU_EDGE_MARGIN_PX = 4;

export class LayerPanel {
  private renderedSignature = "";
  /** Increments per opacity slider gesture so each drag is one undo step. */
  private opacityGestureSequence = 0;
  /** Increments per colour picker session so each one is one undo step. */
  private colorGestureSequence = 0;
  /** Colour layer the picker is editing. */
  private colorTargetLayerId: LayerId | null = null;
  /** Layers picked with Ctrl+click (always includes the active layer). Panel state, not document state. */
  private selectedLayerIds = new Set<LayerId>();
  /** Active layer at the last render; a change from outside resets the multi-selection. */
  private lastActiveLayerId: LayerId | null = null;
  /** Groups whose members are hidden in the list. */
  private readonly collapsedGroupIds = new Set<LayerId>();

  /**
   * @param elements - Panel DOM elements.
   * @param store - Document store to read and edit.
   * @param hooks - Commands the app implements.
   */
  constructor(
    private readonly elements: LayerPanelElements,
    private readonly store: DocumentStore,
    private readonly hooks: LayerPanelHooks,
  ) {
    this.attachListHandlers();
    this.attachControlHandlers();
    this.attachMenuHandlers();
    this.attachColorPickerHandlers();
  }

  /**
   * Updates the panel for the given document.
   * @param document - Current document.
   */
  render(document: ImageDocument): void {
    this.syncSelection(document);
    const signature = this.buildListSignature(document);
    if (signature !== this.renderedSignature) {
      this.renderedSignature = signature;
      this.rebuildList(document);
    }
    this.syncControls(document);
  }

  /**
   * Keeps the multi-selection consistent with the document: drops removed
   * layers, resets to the active layer when the selection changed elsewhere
   * (canvas click, undo), and expands groups so the active layer is listed.
   */
  private syncSelection(document: ImageDocument): void {
    const activeLayerId = document.activeLayerId;
    if (activeLayerId !== this.lastActiveLayerId || (activeLayerId && !this.selectedLayerIds.has(activeLayerId))) {
      this.selectedLayerIds = new Set(activeLayerId ? [activeLayerId] : []);
      this.lastActiveLayerId = activeLayerId;
    }
    for (const selectedId of [...this.selectedLayerIds]) {
      if (!findLayerById(document, selectedId)) {
        this.selectedLayerIds.delete(selectedId);
      }
    }
    const activeAncestors = activeLayerId ? (findLayerWithAncestors(document, activeLayerId)?.ancestors ?? []) : [];
    for (const group of activeAncestors) {
      this.collapsedGroupIds.delete(group.id);
    }
  }

  /** @returns The rows to show: members of collapsed groups are left out. */
  private listVisibleRows(document: ImageDocument): { node: LayerNode; depth: number }[] {
    const rows = listLayersTopFirst(document);
    const visibleRows: { node: LayerNode; depth: number }[] = [];
    // Depth of the collapsed group whose members are currently being skipped.
    let skipDeeperThan = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (row.depth > skipDeeperThan) {
        continue;
      }
      skipDeeperThan = Number.POSITIVE_INFINITY;
      visibleRows.push(row);
      if (row.node.kind === "group" && this.collapsedGroupIds.has(row.node.id)) {
        skipDeeperThan = row.depth;
      }
    }
    return visibleRows;
  }

  /** Rebuilds the list items, top of stack first. */
  private rebuildList(document: ImageDocument): void {
    const listItems = this.listVisibleRows(document).map(({ node, depth }) => this.createLayerRow(document, node, depth));
    this.elements.layerList.replaceChildren(...listItems);
  }

  /**
   * Builds one row: indent, collapse arrow (groups), visibility, kind icon, name, lock.
   * @returns The list item.
   */
  private createLayerRow(document: ImageDocument, node: LayerNode, depth: number): HTMLLIElement {
    const listItem = window.document.createElement("li");
    listItem.className = "layer-item";
    listItem.classList.toggle("active", node.id === document.activeLayerId);
    listItem.classList.toggle("selected", this.selectedLayerIds.has(node.id));
    listItem.dataset.layerId = node.id;
    listItem.dataset.layerKind = node.kind;
    listItem.style.setProperty("--depth", String(depth));

    const indent = window.document.createElement("span");
    indent.className = "layer-indent";

    const visibilityToggle = createRowButton("visibility-toggle", node.visible ? "👁" : "–", node.visible ? "Hide layer" : "Show layer");
    visibilityToggle.dataset.toggleVisibility = node.id;

    const nameLabel = window.document.createElement("span");
    nameLabel.className = "layer-name";
    // textContent (never innerHTML): file names are untrusted input.
    nameLabel.textContent = node.name;
    nameLabel.title = node.name;

    const lockToggle = createRowButton("lock-toggle", node.locked ? "🔒" : "🔓", node.locked ? "Unlock layer" : "Lock layer");
    lockToggle.classList.toggle("locked", node.locked);
    lockToggle.dataset.toggleLock = node.id;

    listItem.append(indent, this.createCollapseControl(node), visibilityToggle, createKindIcon(node), nameLabel, lockToggle);
    return listItem;
  }

  /** @returns A collapse arrow for a group, or an equally wide spacer for other layers. */
  private createCollapseControl(node: LayerNode): HTMLElement {
    if (node.kind !== "group") {
      const spacer = window.document.createElement("span");
      spacer.className = "collapse-spacer";
      return spacer;
    }
    const isCollapsed = this.collapsedGroupIds.has(node.id);
    const collapseToggle = createRowButton("collapse-toggle", isCollapsed ? "▸" : "▾", isCollapsed ? "Expand group" : "Collapse group");
    collapseToggle.dataset.toggleCollapse = node.id;
    return collapseToggle;
  }

  /** Enables buttons and mirrors the active layer's opacity in the slider. */
  private syncControls(document: ImageDocument): void {
    const activeLayer = findLayerById(document, document.activeLayerId);
    this.elements.opacitySlider.disabled = !activeLayer;
    this.elements.deleteButton.disabled = !activeLayer;
    this.elements.mergeButton.disabled = !this.canMerge(document);
    this.elements.mergeButton.title = this.describeMergeAction();
    // A move that would change nothing (top or bottom of the whole stack) returns the same document.
    this.elements.moveUpButton.disabled = !activeLayer || moveLayerInStack(document, activeLayer.id, 1) === document;
    this.elements.moveDownButton.disabled = !activeLayer || moveLayerInStack(document, activeLayer.id, -1) === document;
    const sliderValue = String(Math.round((activeLayer?.opacity ?? 1) * 100));
    if (this.elements.opacitySlider.value !== sliderValue) {
      this.elements.opacitySlider.value = sliderValue;
    }
  }

  /** Row clicks: toggles (visibility, lock, collapse), selection, and the right-click menu. */
  private attachListHandlers(): void {
    const { layerList } = this.elements;
    layerList.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (this.handleRowToggle(target)) {
        return;
      }
      const clickedLayerId = target.closest<HTMLElement>("[data-layer-id]")?.dataset.layerId;
      if (clickedLayerId) {
        this.selectLayer(clickedLayerId, event.ctrlKey || event.metaKey);
      }
    });
    layerList.addEventListener("contextmenu", (event) => {
      const clickedLayerId = (event.target as HTMLElement).closest<HTMLElement>("[data-layer-id]")?.dataset.layerId;
      event.preventDefault();
      // Right-clicking outside the selection selects that layer alone (keeps a multi-selection otherwise).
      if (clickedLayerId && !this.selectedLayerIds.has(clickedLayerId)) {
        this.selectLayer(clickedLayerId, false);
      }
      this.openMenuAt(event.clientX, event.clientY);
    });
  }

  /**
   * Handles a click on a row's visibility, lock or collapse button, or a colour swatch.
   * @returns True when the click was one of those.
   */
  private handleRowToggle(target: HTMLElement): boolean {
    const toggledVisibilityId = target.closest<HTMLElement>("[data-toggle-visibility]")?.dataset.toggleVisibility;
    if (toggledVisibilityId) {
      const layer = findLayerById(this.store.getDocument(), toggledVisibilityId);
      if (layer) {
        this.store.applyChange((document) => setLayerVisibility(document, toggledVisibilityId, !layer.visible));
      }
      return true;
    }
    const toggledLockId = target.closest<HTMLElement>("[data-toggle-lock]")?.dataset.toggleLock;
    if (toggledLockId) {
      this.toggleLock(toggledLockId);
      return true;
    }
    const swatchLayerId = target.closest<HTMLElement>("[data-edit-color]")?.dataset.editColor;
    if (swatchLayerId) {
      // Clicking the swatch selects the colour layer and opens its picker.
      this.selectLayer(swatchLayerId, false);
      this.openColorPicker(swatchLayerId);
      return true;
    }
    const toggledCollapseId = target.closest<HTMLElement>("[data-toggle-collapse]")?.dataset.toggleCollapse;
    if (toggledCollapseId) {
      if (!this.collapsedGroupIds.delete(toggledCollapseId)) {
        this.collapsedGroupIds.add(toggledCollapseId);
      }
      this.render(this.store.getDocument());
      return true;
    }
    return false;
  }

  /**
   * Makes a layer active. With Ctrl, adds it to (or removes it from) the multi-selection used by Group.
   * @param layerId - Clicked layer.
   * @param extendSelection - True for Ctrl+click.
   */
  private selectLayer(layerId: LayerId, extendSelection: boolean): void {
    const document = this.store.getDocument();
    if (extendSelection && this.selectedLayerIds.has(layerId) && this.selectedLayerIds.size > 1) {
      // Ctrl+click on a selected layer deselects it; another selected layer becomes active.
      this.selectedLayerIds.delete(layerId);
      const nextActiveId = layerId === document.activeLayerId ? [...this.selectedLayerIds][0]! : document.activeLayerId;
      this.activateKeepingSelection(nextActiveId);
      return;
    }
    if (extendSelection) {
      this.selectedLayerIds.add(layerId);
    } else {
      this.selectedLayerIds = new Set([layerId]);
    }
    this.activateKeepingSelection(layerId);
  }

  /** Changes the active layer without resetting the multi-selection. */
  private activateKeepingSelection(layerId: LayerId | null): void {
    this.lastActiveLayerId = layerId;
    // Selecting is not an undo step of its own.
    this.store.applyChange((document) => setActiveLayer(document, layerId), { recordHistory: false });
    // The active layer may not have changed, but the highlighted rows did.
    this.render(this.store.getDocument());
  }

  /** Wires the opacity slider and the stack buttons. */
  private attachControlHandlers(): void {
    const { opacitySlider, moveUpButton, moveDownButton } = this.elements;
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
    this.elements.mergeButton.addEventListener("click", () => this.mergeSelectedLayers());
  }

  /** @returns True when the selection has something to merge (two or more layers, or a layer below). */
  private canMerge(document: ImageDocument): boolean {
    return resolveMergeSelection(document, [...this.selectedLayerIds]).length >= 2;
  }

  /** @returns "Merge layers" for a multi-selection, otherwise "Merge down". */
  private describeMergeAction(): string {
    return this.selectedLayerIds.size > 1 ? "Merge layers" : "Merge down";
  }

  /** Merges the selection, or the active layer into the one below. */
  mergeSelectedLayers(): void {
    this.hooks.mergeLayers([...this.selectedLayerIds]);
  }

  /** Opens and closes the layer menu and runs its commands. */
  private attachMenuHandlers(): void {
    const { menu, menuButton } = this.elements;
    menuButton.addEventListener("click", () => {
      if (!menu.hidden) {
        this.closeMenu();
        return;
      }
      const buttonBounds = menuButton.getBoundingClientRect();
      this.openMenuAt(buttonBounds.right, buttonBounds.bottom);
    });
    menu.addEventListener("click", (event) => {
      const command = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-layer-command]");
      if (!command || command.disabled) {
        return;
      }
      this.closeMenu();
      this.runMenuCommand(command.dataset.layerCommand as LayerMenuCommand);
    });
    // Any press outside the menu (and its own button) closes it.
    window.addEventListener("pointerdown", (event) => {
      const target = event.target as Node;
      if (!menu.hidden && !menu.contains(target) && !menuButton.contains(target)) {
        this.closeMenu();
      }
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !menu.hidden) {
        this.closeMenu();
      }
    });
    window.addEventListener("blur", () => this.closeMenu());
    window.addEventListener("resize", () => this.closeMenu());
  }

  /**
   * Shows the layer menu with its top-right or top-left corner at a point,
   * kept inside the window, with commands enabled for the current selection.
   * @param clientX - Horizontal position in CSS pixels.
   * @param clientY - Vertical position in CSS pixels.
   */
  private openMenuAt(clientX: number, clientY: number): void {
    const { menu } = this.elements;
    this.syncMenuCommands(this.store.getDocument());
    menu.hidden = false;
    const menuBounds = menu.getBoundingClientRect();
    const left = Math.min(clientX, window.innerWidth - menuBounds.width - MENU_EDGE_MARGIN_PX);
    const top = Math.min(clientY, window.innerHeight - menuBounds.height - MENU_EDGE_MARGIN_PX);
    menu.style.left = `${Math.max(MENU_EDGE_MARGIN_PX, left)}px`;
    menu.style.top = `${Math.max(MENU_EDGE_MARGIN_PX, top)}px`;
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }

  /** Hides the layer menu. */
  private closeMenu(): void {
    this.elements.menu.hidden = true;
  }

  /** Enables each menu command only when it can act on the current selection. */
  private syncMenuCommands(document: ImageDocument): void {
    const activeLayer = findLayerById(document, document.activeLayerId);
    const commandEnabled: Record<LayerMenuCommand, boolean> = {
      "new-blank": true,
      "new-color": true,
      "change-color": activeLayer?.kind === "color",
      "convert-to-pixels": activeLayer?.kind === "image" && activeLayer.text !== undefined,
      "toggle-lock": !!activeLayer,
      group: this.selectedLayerIds.size > 0,
      ungroup: activeLayer?.kind === "group",
      merge: this.canMerge(document),
      delete: !!activeLayer,
    };
    for (const commandButton of this.elements.menu.querySelectorAll<HTMLButtonElement>("[data-layer-command]")) {
      const command = commandButton.dataset.layerCommand as LayerMenuCommand;
      commandButton.disabled = !commandEnabled[command];
      if (command === "toggle-lock") {
        commandButton.textContent = activeLayer?.locked ? "Unlock" : "Lock";
      }
      if (command === "merge") {
        commandButton.textContent = this.describeMergeAction();
      }
    }
  }

  /** Runs one layer menu command. */
  private runMenuCommand(command: LayerMenuCommand): void {
    const commandActions: Record<LayerMenuCommand, () => void> = {
      "new-blank": () => this.hooks.createBlankLayer(),
      "new-color": () => this.hooks.createColorLayer(),
      "change-color": () => {
        const activeLayerId = this.store.getDocument().activeLayerId;
        if (activeLayerId) {
          this.openColorPicker(activeLayerId);
        }
      },
      "convert-to-pixels": () => {
        const activeLayerId = this.store.getDocument().activeLayerId;
        if (activeLayerId) {
          this.hooks.convertTextToPixels(activeLayerId);
        }
      },
      "toggle-lock": () => {
        const activeLayerId = this.store.getDocument().activeLayerId;
        if (activeLayerId) {
          this.toggleLock(activeLayerId);
        }
      },
      group: () => this.groupSelectedLayers(),
      ungroup: () => this.ungroupActiveLayer(),
      merge: () => this.mergeSelectedLayers(),
      delete: () => this.deleteActiveLayer(),
    };
    commandActions[command]();
  }

  /** Locks an unlocked layer or unlocks a locked one (one undo step). */
  private toggleLock(layerId: LayerId): void {
    const layer = findLayerById(this.store.getDocument(), layerId);
    if (layer) {
      this.store.applyChange((document) => setLayerLocked(document, layerId, !layer.locked));
    }
  }

  /** Groups the Ctrl+click selection (or just the active layer) into a new group. */
  groupSelectedLayers(): void {
    const selectedIds = [...this.selectedLayerIds];
    if (selectedIds.length === 0) {
      this.hooks.showMessage("Select the layers to group first.");
      return;
    }
    this.store.applyChange((document) => groupLayers(document, selectedIds, createNextLayerName(document, "Group")));
  }

  /** Replaces the active group with its members. */
  ungroupActiveLayer(): void {
    const activeLayer = findLayerById(this.store.getDocument(), this.store.getDocument().activeLayerId);
    if (activeLayer?.kind !== "group") {
      this.hooks.showMessage("Select a group to ungroup.");
      return;
    }
    this.store.applyChange((document) => ungroupLayer(document, activeLayer.id));
  }

  /** Deletes the active layer, unless it (or something in or around it) is locked. */
  deleteActiveLayer(): void {
    const document = this.store.getDocument();
    const activeLayerId = document.activeLayerId;
    if (!activeLayerId) {
      return;
    }
    if (isLayerDeletionBlocked(document, activeLayerId)) {
      this.hooks.showMessage("Locked layers (or groups holding one) cannot be deleted. Unlock them first.");
      return;
    }
    this.store.applyChange((currentDocument) => removeLayer(currentDocument, activeLayerId));
  }

  /**
   * Opens the colour picker on a colour layer's colour (from the menu or its swatch).
   * @param layerId - Colour layer to edit; anything else is ignored.
   */
  private openColorPicker(layerId: LayerId): void {
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, layerId);
    if (activeLayer?.kind !== "color") {
      return;
    }
    if (isLayerEffectivelyLocked(document, activeLayer.id)) {
      this.hooks.showMessage(`"${activeLayer.name}" is locked.`);
      return;
    }
    const { colorInput } = this.elements;
    this.colorTargetLayerId = activeLayer.id;
    this.colorGestureSequence += 1;
    colorInput.value = formatHexColor(activeLayer.color);
    // The list may have been rebuilt by selecting the layer, so look the swatch up now.
    const swatchElement = this.elements.layerList.querySelector(`[data-edit-color="${CSS.escape(activeLayer.id)}"]`);
    this.hooks.openColorChooser(colorInput, swatchElement ?? this.elements.menuButton);
  }

  /** Live-updates the colour layer while the picker is open; one picker session is one undo step. */
  private attachColorPickerHandlers(): void {
    const { colorInput } = this.elements;
    colorInput.addEventListener("input", () => {
      const targetLayerId = this.colorTargetLayerId;
      if (!targetLayerId) {
        return;
      }
      const pickedColor = parseHexColor(colorInput.value);
      this.store.applyChange((document) => setColorLayerColor(document, targetLayerId, pickedColor), {
        coalesceKey: `layer-color-${this.colorGestureSequence}`,
      });
    });
    colorInput.addEventListener("change", () => {
      this.colorGestureSequence += 1;
    });
  }

  /** Runs an operation on the active layer when one is selected. */
  private applyToActiveLayer(
    operation: (document: ImageDocument, layerId: string) => ImageDocument,
    options: ChangeOptions = {},
  ): void {
    this.store.applyChange((document) => (document.activeLayerId ? operation(document, document.activeLayerId) : document), options);
  }

  /**
   * Captures exactly what the list displays, so position-only changes (dragging)
   * do not rebuild the DOM.
   */
  private buildListSignature(document: ImageDocument): string {
    const rowParts = this.listVisibleRows(document).map(({ node, depth }) => {
      const colorPart = node.kind === "color" ? formatHexColor(node.color) : "";
      // Text layers show a different icon from plain image layers.
      const textPart = node.kind === "image" && node.text ? "text" : "";
      const selectedPart = this.selectedLayerIds.has(node.id) ? 1 : 0;
      const collapsedPart = this.collapsedGroupIds.has(node.id) ? 1 : 0;
      return [node.id, node.kind, depth, node.visible ? 1 : 0, node.locked ? 1 : 0, selectedPart, collapsedPart, colorPart, textPart, node.name].join("|");
    });
    return `${document.activeLayerId ?? ""}\n${rowParts.join("\n")}`;
  }
}

/**
 * @param className - Class of the button.
 * @param label - Visible text (an icon character).
 * @param title - Tooltip.
 * @returns A small row button.
 */
function createRowButton(className: string, label: string, title: string): HTMLButtonElement {
  const button = window.document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.title = title;
  return button;
}

/**
 * @returns A small icon telling image, text, colour and group layers apart. A
 * colour layer's icon is a swatch button that opens its colour picker.
 */
function createKindIcon(node: LayerNode): HTMLElement {
  if (node.kind === "color") {
    const swatch = createRowButton("layer-kind-icon color-swatch", "", "Change colour");
    swatch.style.background = formatHexColor(node.color);
    swatch.dataset.editColor = node.id;
    return swatch;
  }
  const icon = window.document.createElement("span");
  icon.className = "layer-kind-icon";
  if (node.kind === "group") {
    icon.classList.add("group-icon");
    icon.textContent = "📁";
    icon.title = "Group";
  } else if (node.text) {
    icon.classList.add("text-icon");
    icon.textContent = "T";
    icon.title = "Text layer (edit it with the Text tool)";
  } else {
    icon.classList.add("image-icon");
    icon.textContent = "▣";
    icon.title = "Image layer";
  }
  return icon;
}
