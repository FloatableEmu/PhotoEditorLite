/**
 * Holds the current document, its undo/redo history, and notifies listeners
 * when it changes. All edits go through `applyChange`.
 *
 * History stores whole document snapshots. That is cheap because the model
 * holds no pixels (a snapshot is a few hundred bytes); pixel sources are
 * shared by reference. The renderer must therefore keep every texture that
 * any snapshot references; see `collectAllReferencedPixelSources`.
 */
import { collectReferencedPixelSources, type ImageDocument, type PixelSourceId } from "./document-model";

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

export class DocumentStore {
  private currentDocument: ImageDocument;
  private readonly listeners = new Set<DocumentListener>();
  private undoStack: ImageDocument[] = [];
  private redoStack: ImageDocument[] = [];
  /** Coalesce key of the most recent recorded change, or null to force a new step. */
  private lastCoalesceKey: string | null = null;

  /**
   * @param initialDocument - Document to start with.
   */
  constructor(initialDocument: ImageDocument) {
    this.currentDocument = initialDocument;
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
    const restoredDocument = this.undoStack.pop();
    if (!restoredDocument) {
      return;
    }
    this.redoStack.push(this.currentDocument);
    this.lastCoalesceKey = null;
    this.replaceCurrent(restoredDocument);
  }

  /** Re-applies the last undone change. */
  redo(): void {
    const restoredDocument = this.redoStack.pop();
    if (!restoredDocument) {
      return;
    }
    this.undoStack.push(this.currentDocument);
    this.lastCoalesceKey = null;
    this.replaceCurrent(restoredDocument);
  }

  /**
   * Every pixel source referenced by the current document or any history
   * snapshot. Textures outside this set can be freed safely.
   * @returns Set of pixel source ids.
   */
  collectAllReferencedPixelSources(): Set<PixelSourceId> {
    const referencedSources = collectReferencedPixelSources(this.currentDocument);
    for (const snapshot of [...this.undoStack, ...this.redoStack]) {
      for (const sourceId of collectReferencedPixelSources(snapshot)) {
        referencedSources.add(sourceId);
      }
    }
    return referencedSources;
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
      this.undoStack.push(previousDocument);
      if (this.undoStack.length > MAX_HISTORY_STEPS) {
        this.undoStack.shift();
      }
    }
    this.redoStack = [];
    this.lastCoalesceKey = coalesceKey;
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
