/**
 * Entry point: collects the DOM elements and starts the app. If WebGL2 is
 * unavailable the error is shown in the canvas area instead of a blank window.
 */
import { PhotoshopLiteApp } from "./app";

/**
 * Finds an element by id or fails loudly (a missing element is a build bug).
 * @param elementId - Element id in index.html.
 * @returns The element.
 */
function requireElement<ElementType extends Element>(elementId: string): ElementType {
  const element = document.getElementById(elementId);
  if (!element) {
    throw new Error(`Missing #${elementId} in index.html`);
  }
  return element as unknown as ElementType;
}

/** Builds the app from the page's elements. */
function startApp(): void {
  const toolbar = requireElement<HTMLElement>("toolbar");
  const layerPanelRoot = requireElement<HTMLElement>("layer-panel");
  const findPanelButton = (actionName: string): HTMLButtonElement => {
    const button = layerPanelRoot.querySelector<HTMLButtonElement>(`[data-action="${actionName}"]`);
    if (!button) {
      throw new Error(`Missing layer panel button ${actionName}`);
    }
    return button;
  };
  try {
    new PhotoshopLiteApp({
      toolbar,
      toolBar: requireElement<HTMLElement>("tool-bar"),
      optionsBar: requireElement<HTMLElement>("options-bar"),
      viewport: {
        container: requireElement<HTMLElement>("viewport"),
        canvas: requireElement<HTMLCanvasElement>("render-canvas"),
        overlay: requireElement<SVGSVGElement>("overlay"),
        dropHint: requireElement<HTMLElement>("drop-hint"),
      },
      layerPanel: {
        layerList: requireElement<HTMLOListElement>("layer-list"),
        opacitySlider: requireElement<HTMLInputElement>("layer-opacity"),
        moveUpButton: findPanelButton("layer-up"),
        moveDownButton: findPanelButton("layer-down"),
        deleteButton: findPanelButton("layer-delete"),
        mergeButton: findPanelButton("layer-merge"),
        menuButton: requireElement<HTMLButtonElement>("layer-menu-button"),
        menu: requireElement<HTMLElement>("layer-menu"),
        colorInput: requireElement<HTMLInputElement>("layer-color-input"),
      },
      assetPanel: {
        chooseFolderButton: requireElement<HTMLButtonElement>("asset-choose-folder"),
        folderLabel: requireElement<HTMLElement>("asset-folder-label"),
        groupsContainer: requireElement<HTMLElement>("asset-groups"),
        vectorSizeInput: requireElement<HTMLInputElement>("asset-vector-size"),
      },
      statusBar: requireElement<HTMLElement>("status-bar"),
      scrollBars: {
        horizontal: requireElement<HTMLElement>("scroll-bar-horizontal"),
        vertical: requireElement<HTMLElement>("scroll-bar-vertical"),
      },
      canvasSizeDialog: requireElement<HTMLDialogElement>("canvas-size-dialog"),
      settingsDialog: requireElement<HTMLDialogElement>("settings-dialog"),
      exportDialog: requireElement<HTMLDialogElement>("export-dialog"),
      colorPopover: requireElement<HTMLElement>("color-popover"),
    });
  } catch (error) {
    const dropHint = requireElement<HTMLElement>("drop-hint");
    dropHint.textContent = `Photoshop Lite could not start: ${error instanceof Error ? error.message : String(error)}`;
    console.error(error);
  }
}

startApp();
