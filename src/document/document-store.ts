/**
 * Holds the current document, its undo/redo history, and notifies listeners
 * when it changes. Document edits go through `applyChange`; in-place pixel
 * edits go through `recordPixelEdit`.
 *
 * History stores whole document snapshots. That is cheap because the model
 * holds no pixels (a snapshot is a few hundred bytes); pixel sources are
 * shared by reference. The renderer must therefore keep every texture that
 * any snapshot references; see `collectAllReferencedPixelSources`.
 *
 * Pixel edits (fill, and later brush strokes) change a texture in place and
 * keep only the changed rectangle as a patch on their history step. Undo
 * and redo swap those patches back into the textures, strictly in history
 * order, so a texture always holds the version the current document expects.
 */
import { collectReferencedPixelSources, type ImageDocument, type PixelSourceId } from "./document-model";
import { measureSelectionBytes, type SelectionMask } from "./selection-mask";
import { measureEncodedBytes, swapPixelPatch, type PixelPatch, type PixelPatchTarget } from "./pixel-patch";
import { convertTextLayersUsingSources } from "./text-layer-operations";

export type DocumentListener = (currentDocument: ImageDocument, previousDocument: ImageDocument) => void;

/** How a change interacts with undo history. */
export interface ChangeOptions {
  /**
   * False for changes that should not be undoable on their own, such as
   * selecting a layer. Defaults to true.
   */
  readonly recordHistory?: boolean;
  /**
   * Consecutive changes with the same key merge into one undo step, so a
   * whole drag or slider movement undoes at once. Use a key that is unique
   * per gesture.
   */
  readonly coalesceKey?: string;
}

/** Undo steps kept. Older steps are dropped, which can free pixel memory. */
export const MAX_HISTORY_STEPS = 50;

/**
 * Most memory that undo/redo history may hold on its own (textures only
 * history still references, plus pixel patches). Past it the oldest steps
 * are dropped. Sized for a 4 GB machine.
 */
export const HISTORY_MEMORY_BUDGET_BYTES = 768 * 1024 ** 2;

/** One undo or redo entry: the document to go back to, and pixels to swap on the way. */
interface HistoryStep {
  readonly document: ImageDocument;
  /** Empty for document-only changes. Swapped in reverse order on undo, in order on redo. */
  readonly pixelPatches: readonly PixelPatch[];
}

/** No pixel target: patches cannot be swapped (unit tests of document-only history). */
const NO_PIXEL_TARGET: PixelPatchTarget = {
  readPixelRect: () => null,
  writePixelRect: () => undefined,
};

export class DocumentStore {
  private currentDocument: ImageDocument;
  private readonly listeners = new Set<DocumentListener>();
  private undoStack: HistoryStep[] = [];
  private redoStack: HistoryStep[] = [];
  private pixelPatchTarget: PixelPatchTarget = NO_PIXEL_TARGET;
  /** Coalesce key of the most recent recorded change, or null to force a new step. */
  private lastCoalesceKey: string | null = null;

  /**
   * @param initialDocument - Document to start with.
   */
  constructor(initialDocument: ImageDocument) {
    this.currentDocument = initialDocument;
  }

  /**
   * Connects the textures that pixel patches are swapped into on undo/redo.
   * @param target - Usually the renderer.
   */
  setPixelPatchTarget(target: PixelPatchTarget): void {
    this.pixelPatchTarget = target;
  }

  /** @returns The current document snapshot. */
  getDocument(): ImageDocument {
    return this.currentDocument;
  }

  /**
   * Applies a pure operation to the current document. Operations that return
   * the same object are no-ops and touch neither history nor listeners.
   * @param operation - Pure function producing the next document.
   * @param options - History behaviour for this change.
   */
  applyChange(operation: (document: ImageDocument) => ImageDocument, options: ChangeOptions = {}): void {
    const previousDocument = this.currentDocument;
    const nextDocument = operation(previousDocument);
    if (nextDocument === previousDocument) {
      return;
    }
    if (options.recordHistory !== false) {
      this.recordUndoStep(previousDocument, options.coalesceKey ?? null);
    }
    this.replaceCurrent(nextDocument);
  }

  /**
   * Records an edit that already changed textures in place, as one undo
   * step. The document itself is unchanged (the layer keeps its pixel
   * source), so listeners are notified with the same document object.
   * Never merges with the previous step.
   *
   * An optional document change joins the same undo step, for edits that
   * change pixels and the layer stack together (Layer via Cut adds a layer,
   * clears the selected pixels and drops the selection in one step).
   * @param pixelPatches - The changed rectangles' pixels from before the edit.
   * @param documentChange - Optional pure operation applied in the same step.
   */
  recordPixelEdit(pixelPatches: readonly PixelPatch[], documentChange?: (document: ImageDocument) => ImageDocument): void {
    if (pixelPatches.length === 0) {
      if (documentChange) {
        this.applyChange(documentChange);
      }
      return;
    }
    this.pushUndoStep({ document: this.currentDocument, pixelPatches });
    this.redoStack = [];
    this.lastCoalesceKey = null;
    const changedDocument = documentChange ? documentChange(this.currentDocument) : this.currentDocument;
    // A text layer whose pixels were painted on no longer matches its text: it becomes plain pixels.
    const editedSourceIds = new Set(pixelPatches.map((patch) => patch.sourceId));
    this.replaceCurrent(convertTextLayersUsingSources(changedDocument, editedSourceIds));
  }

  /**
   * Replaces the document and forgets all history (used by "New document",
   * which also frees the pixels history was holding on to).
   * @param document - The new document.
   */
  resetWithDocument(document: ImageDocument): void {
    this.undoStack = [];
    this.redoStack = [];
    this.lastCoalesceKey = null;
    this.replaceCurrent(document);
  }

  /** @returns True when there is a step to undo. */
  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** @returns True when there is a step to redo. */
  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Restores the state before the last recorded change. */
  undo(): void {
    const restoredStep = this.undoStack.pop();
    if (!restoredStep) {
      return;
    }
    for (const patch of [...restoredStep.pixelPatches].reverse()) {
      swapPixelPatch(patch, this.pixelPatchTarget);
    }
    this.redoStack.push({ document: this.currentDocument, pixelPatches: restoredStep.pixelPatches });
    this.lastCoalesceKey = null;
    this.replaceCurrent(restoredStep.document);
  }

  /** Re-applies the last undone change. */
  redo(): void {
    const restoredStep = this.redoStack.pop();
    if (!restoredStep) {
      return;
    }
    for (const patch of restoredStep.pixelPatches) {
      swapPixelPatch(patch, this.pixelPatchTarget);
    }
    this.undoStack.push({ document: this.currentDocument, pixelPatches: restoredStep.pixelPatches });
    this.lastCoalesceKey = null;
    this.replaceCurrent(restoredStep.document);
  }

  /**
   * Every pixel source referenced by the current document or any history
   * snapshot. Textures outside this set can be freed safely.
   * @returns Set of pixel source ids.
   */
  collectAllReferencedPixelSources(): Set<PixelSourceId> {
    const referencedSources = collectReferencedPixelSources(this.currentDocument);
    for (const step of [...this.undoStack, ...this.redoStack]) {
      for (const sourceId of collectReferencedPixelSources(step.document)) {
        referencedSources.add(sourceId);
      }
    }
    return referencedSources;
  }

  /** @returns Bytes held by the pixel patches of all undo and redo steps. */
  getPatchMemoryBytes(): number {
    let totalBytes = 0;
    for (const step of [...this.undoStack, ...this.redoStack]) {
      for (const patch of step.pixelPatches) {
        totalBytes += measureEncodedBytes(patch.encodedPixels);
      }
    }
    return totalBytes;
  }

  /**
   * Bytes held by selection masks that only undo/redo steps still use
   * (masks are shared by reference, so each is counted once).
   * @returns Total bytes.
   */
  getHistorySelectionBytes(): number {
    const countedMasks = new Set<SelectionMask>();
    if (this.currentDocument.selection) {
      countedMasks.add(this.currentDocument.selection);
    }
    let totalBytes = 0;
    for (const step of [...this.undoStack, ...this.redoStack]) {
      const selection = step.document.selection;
      if (selection && !countedMasks.has(selection)) {
        countedMasks.add(selection);
        totalBytes += measureSelectionBytes(selection);
      }
    }
    return totalBytes;
  }

  /**
   * Drops history until the memory it holds fits the budget: the oldest
   * undo steps first, then the redo steps furthest from the present. The
   * current document is never affected.
   * @param budgetBytes - Most memory history may hold.
   * @param measureHistoryBytes - Memory held only by history right now (must reflect released textures).
   * @param releaseUnreferenced - Frees textures that no remaining step references.
   * @returns Number of steps dropped.
   */
  trimHistoryToBudget(budgetBytes: number, measureHistoryBytes: () => number, releaseUnreferenced: () => void): number {
    let droppedSteps = 0;
    while (measureHistoryBytes() > budgetBytes && (this.undoStack.length > 0 || this.redoStack.length > 0)) {
      if (this.undoStack.length > 0) {
        this.undoStack.shift();
      } else {
        this.redoStack.shift();
      }
      droppedSteps += 1;
      releaseUnreferenced();
    }
    return droppedSteps;
  }

  /**
   * Registers a change listener.
   * @param listener - Called after each effective change, including undo/redo.
   * @returns Function that unregisters the listener.
   */
  subscribe(listener: DocumentListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Pushes the pre-change state unless this change continues the previous
   * gesture (same coalesce key). Any new step invalidates redo.
   */
  private recordUndoStep(previousDocument: ImageDocument, coalesceKey: string | null): void {
    const continuesGesture = coalesceKey !== null && coalesceKey === this.lastCoalesceKey;
    if (!continuesGesture) {
      this.pushUndoStep({ document: previousDocument, pixelPatches: [] });
    }
    this.redoStack = [];
    this.lastCoalesceKey = coalesceKey;
  }

  /** Adds an undo step, dropping the oldest past MAX_HISTORY_STEPS. */
  private pushUndoStep(step: HistoryStep): void {
    this.undoStack.push(step);
    if (this.undoStack.length > MAX_HISTORY_STEPS) {
      this.undoStack.shift();
    }
  }

  /** Swaps in a new current document and notifies listeners. */
  private replaceCurrent(nextDocument: ImageDocument): void {
    const previousDocument = this.currentDocument;
    this.currentDocument = nextDocument;
    for (const listener of this.listeners) {
      listener(nextDocument, previousDocument);
    }
  }
}
