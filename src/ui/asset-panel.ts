/**
 * Assets panel: browses an image library folder and lets the user add any
 * asset to the canvas by clicking it or dragging it onto the viewport.
 *
 * Thumbnails are generated lazily (only when scrolled into view) and one at
 * a time, and each decoded image is released right after it is drawn into a
 * small thumbnail canvas. A library of hundreds of large PNGs therefore costs
 * only a few megabytes of memory.
 */
import { decodeImageBytes, DEFAULT_VECTOR_LONGEST_SIDE_PX, getFileExtension, getFileStem } from "../io/image-decoder";
import type { AssetEntry, AssetLibrary, AssetLibrarySource } from "../platform/asset-library-source";

/** MIME type used to drag an asset from the panel onto the canvas. */
export const ASSET_DRAG_MIME_TYPE = "application/x-photoeditorlite-asset";

/** Thumbnail edge length in CSS pixels. */
const THUMBNAIL_SIZE_PX = 64;
const VECTOR_SIZE_STORAGE_KEY = "photoeditorlite.vectorLongestSidePx";
const MIN_VECTOR_SIZE_PX = 16;
const MAX_VECTOR_SIZE_PX = 8192;

/** Elements the panel manages. */
export interface AssetPanelElements {
  readonly chooseFolderButton: HTMLButtonElement;
  readonly folderLabel: HTMLElement;
  readonly groupsContainer: HTMLElement;
  readonly vectorSizeInput: HTMLInputElement;
}

/** Called when the user picks an asset by clicking it. */
export type AssetChosenHandler = (entry: AssetEntry) => void;

export class AssetPanel {
  private library: AssetLibrary | null = null;
  private readonly thumbnailQueue: Array<{ entry: AssetEntry; canvas: HTMLCanvasElement }> = [];
  private isGeneratingThumbnails = false;
  private readonly visibilityObserver: IntersectionObserver;

  /**
   * @param elements - Panel DOM elements.
   * @param librarySource - Where assets come from (disk in Tauri, folder picker in a browser).
   * @param maxTextureSize - GPU limit, passed to the decoder.
   * @param onAssetChosen - Adds the asset to the document.
   */
  constructor(
    private readonly elements: AssetPanelElements,
    private readonly librarySource: AssetLibrarySource,
    private readonly maxTextureSize: number,
    private readonly onAssetChosen: AssetChosenHandler,
  ) {
    this.visibilityObserver = new IntersectionObserver((observations) => this.handleThumbnailsVisible(observations), {
      root: elements.groupsContainer,
      rootMargin: "128px",
    });
    elements.chooseFolderButton.addEventListener("click", () => void this.chooseFolder());
    this.initialiseVectorSizeInput();
    this.attachGridHandlers();
    void this.restorePreviousFolder();
  }

  /** @returns Longest side, in pixels, at which SVG assets are rasterized. */
  getVectorLongestSidePx(): number {
    return clampVectorSize(Number(this.elements.vectorSizeInput.value));
  }

  /**
   * Looks up an asset by its position in the current library.
   * @param assetIndex - Index carried by a drag.
   * @returns The entry, or undefined if the library changed.
   */
  getAssetByIndex(assetIndex: number): AssetEntry | undefined {
    return this.library?.entries[assetIndex];
  }

  /** Lets the user pick a library folder and shows it. */
  private async chooseFolder(): Promise<void> {
    try {
      const pickedLibrary = await this.librarySource.pickLibrary();
      if (pickedLibrary) {
        this.showLibrary(pickedLibrary);
      }
    } catch (error) {
      this.elements.folderLabel.textContent = `Could not open folder: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Re-opens the last library folder, if the host can. */
  private async restorePreviousFolder(): Promise<void> {
    const restoredLibrary = await this.librarySource.restoreLibrary();
    if (restoredLibrary) {
      this.showLibrary(restoredLibrary);
    }
  }

  /**
   * Replaces the panel contents with a library, grouped by subfolder.
   * @param library - Library to show.
   */
  private showLibrary(library: AssetLibrary): void {
    this.library = library;
    this.thumbnailQueue.length = 0;
    this.visibilityObserver.disconnect();
    const truncatedNote = library.wasTruncated ? " (first 2000 shown)" : "";
    this.elements.folderLabel.textContent = `${library.displayName} · ${library.entries.length} images${truncatedNote}`;
    this.elements.folderLabel.title = library.displayName;

    const entriesByGroup = new Map<string, number[]>();
    library.entries.forEach((entry, entryIndex) => {
      const groupIndices = entriesByGroup.get(entry.groupName) ?? [];
      groupIndices.push(entryIndex);
      entriesByGroup.set(entry.groupName, groupIndices);
    });

    const groupSections = [...entriesByGroup].map(([groupName, entryIndices]) => this.buildGroupSection(groupName, entryIndices));
    this.elements.groupsContainer.replaceChildren(...groupSections);
  }

  /** Builds one collapsible subfolder section with its thumbnail grid. */
  private buildGroupSection(groupName: string, entryIndices: readonly number[]): HTMLDetailsElement {
    const groupSection = document.createElement("details");
    groupSection.className = "asset-group";
    groupSection.open = true;
    const groupTitle = document.createElement("summary");
    groupTitle.textContent = `${groupName || "(top level)"} (${entryIndices.length})`;
    const thumbnailGrid = document.createElement("div");
    thumbnailGrid.className = "asset-grid";
    for (const entryIndex of entryIndices) {
      thumbnailGrid.appendChild(this.buildThumbnailButton(entryIndex));
    }
    groupSection.append(groupTitle, thumbnailGrid);
    return groupSection;
  }

  /** Builds a clickable, draggable thumbnail tile; its image is drawn later. */
  private buildThumbnailButton(entryIndex: number): HTMLButtonElement {
    const entry = this.library!.entries[entryIndex]!;
    const thumbnailButton = document.createElement("button");
    thumbnailButton.type = "button";
    thumbnailButton.className = "asset-thumbnail";
    thumbnailButton.draggable = true;
    thumbnailButton.dataset.assetIndex = String(entryIndex);
    // File names are untrusted: only ever placed via textContent / title.
    thumbnailButton.title = `${entry.fileName} (click or drag onto the canvas)`;
    const thumbnailCanvas = document.createElement("canvas");
    const devicePixelRatio = window.devicePixelRatio || 1;
    thumbnailCanvas.width = Math.round(THUMBNAIL_SIZE_PX * devicePixelRatio);
    thumbnailCanvas.height = Math.round(THUMBNAIL_SIZE_PX * devicePixelRatio);
    const caption = document.createElement("span");
    caption.textContent = getFileStem(entry.fileName);
    thumbnailButton.append(thumbnailCanvas, caption);
    this.visibilityObserver.observe(thumbnailButton);
    return thumbnailButton;
  }

  /** Click adds an asset; dragstart carries its index to the viewport. */
  private attachGridHandlers(): void {
    const groupsContainer = this.elements.groupsContainer;
    groupsContainer.addEventListener("click", (event) => {
      const entry = this.findEntryForEventTarget(event.target);
      if (entry) {
        this.onAssetChosen(entry);
      }
    });
    groupsContainer.addEventListener("dragstart", (event) => {
      const thumbnailButton = (event.target as HTMLElement).closest<HTMLElement>("[data-asset-index]");
      if (!thumbnailButton || !event.dataTransfer) {
        return;
      }
      event.dataTransfer.setData(ASSET_DRAG_MIME_TYPE, thumbnailButton.dataset.assetIndex ?? "");
      event.dataTransfer.effectAllowed = "copy";
    });
  }

  /** @returns The asset a click or drag started on, if any. */
  private findEntryForEventTarget(target: EventTarget | null): AssetEntry | undefined {
    const thumbnailButton = (target as HTMLElement | null)?.closest<HTMLElement>("[data-asset-index]");
    return thumbnailButton ? this.getAssetByIndex(Number(thumbnailButton.dataset.assetIndex)) : undefined;
  }

  /** Queues thumbnails that scrolled into view. */
  private handleThumbnailsVisible(observations: IntersectionObserverEntry[]): void {
    for (const observation of observations) {
      if (!observation.isIntersecting) {
        continue;
      }
      const thumbnailButton = observation.target as HTMLElement;
      this.visibilityObserver.unobserve(thumbnailButton);
      const entry = this.getAssetByIndex(Number(thumbnailButton.dataset.assetIndex));
      const canvas = thumbnailButton.querySelector("canvas");
      if (entry && canvas) {
        this.thumbnailQueue.push({ entry, canvas });
      }
    }
    void this.drainThumbnailQueue();
  }

  /** Generates queued thumbnails strictly one at a time. */
  private async drainThumbnailQueue(): Promise<void> {
    if (this.isGeneratingThumbnails) {
      return;
    }
    this.isGeneratingThumbnails = true;
    try {
      for (let queued = this.thumbnailQueue.shift(); queued; queued = this.thumbnailQueue.shift()) {
        await this.drawThumbnail(queued.entry, queued.canvas).catch(() => {
          queued!.canvas.classList.add("thumbnail-failed");
        });
      }
    } finally {
      this.isGeneratingThumbnails = false;
    }
  }

  /**
   * Decodes an asset at reduced size and draws it centred into its tile.
   * Raster images are downscaled during decode; SVGs are rendered small.
   */
  private async drawThumbnail(entry: AssetEntry, canvas: HTMLCanvasElement): Promise<void> {
    const fileBytes = await entry.readBytes();
    const bitmap =
      getFileExtension(entry.fileName) === "svg"
        ? (await decodeImageBytes(fileBytes, entry.fileName, this.maxTextureSize, { vectorLongestSidePx: canvas.width })).bitmap
        : await createImageBitmap(new Blob([fileBytes as BlobPart]), { resizeWidth: canvas.width, resizeQuality: "medium" });
    try {
      const context = canvas.getContext("2d");
      if (!context) {
        return;
      }
      const fitScale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
      const drawWidth = bitmap.width * fitScale;
      const drawHeight = bitmap.height * fitScale;
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight);
    } finally {
      bitmap.close();
    }
  }

  /** Loads the remembered SVG size and saves changes. */
  private initialiseVectorSizeInput(): void {
    const sizeInput = this.elements.vectorSizeInput;
    sizeInput.min = String(MIN_VECTOR_SIZE_PX);
    sizeInput.max = String(MAX_VECTOR_SIZE_PX);
    const storedSize = Number(localStorage.getItem(VECTOR_SIZE_STORAGE_KEY));
    sizeInput.value = String(storedSize > 0 ? clampVectorSize(storedSize) : DEFAULT_VECTOR_LONGEST_SIDE_PX);
    sizeInput.addEventListener("change", () => {
      const clampedSize = clampVectorSize(Number(sizeInput.value));
      sizeInput.value = String(clampedSize);
      localStorage.setItem(VECTOR_SIZE_STORAGE_KEY, String(clampedSize));
    });
  }
}

/**
 * @param requestedSize - User-entered size.
 * @returns A whole number within the allowed range (default when invalid).
 */
function clampVectorSize(requestedSize: number): number {
  if (!Number.isFinite(requestedSize) || requestedSize <= 0) {
    return DEFAULT_VECTOR_LONGEST_SIDE_PX;
  }
  return Math.round(Math.min(MAX_VECTOR_SIZE_PX, Math.max(MIN_VECTOR_SIZE_PX, requestedSize)));
}
