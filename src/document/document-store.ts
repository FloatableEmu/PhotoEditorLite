/**
 * Holds the current document and notifies listeners when it changes.
 * All edits go through `applyChange`, which is the single seam where undo
 * history will hook in.
 */
import type { ImageDocument } from "./document-model";

export type DocumentListener = (currentDocument: ImageDocument, previousDocument: ImageDocument) => void;

export class DocumentStore {
  private currentDocument: ImageDocument;
  private readonly listeners = new Set<DocumentListener>();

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
   * Applies a pure operation to the current document and notifies listeners
   * when the result differs. Operations that return the same object are no-ops.
   * @param operation - Pure function producing the next document.
   */
  applyChange(operation: (document: ImageDocument) => ImageDocument): void {
    const previousDocument = this.currentDocument;
    const nextDocument = operation(previousDocument);
    if (nextDocument === previousDocument) {
      return;
    }
    this.currentDocument = nextDocument;
    for (const listener of this.listeners) {
      listener(nextDocument, previousDocument);
    }
  }

  /**
   * Registers a change listener.
   * @param listener - Called after each effective change.
   * @returns Function that unregisters the listener.
   */
  subscribe(listener: DocumentListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
