/**
 * The Text tool (T).
 *
 * - Click empty canvas: point text, one line per Enter, growing from the click.
 * - Drag: a text box; lines wrap at its width and it grows downwards.
 * - Click a text layer: edit it (click or drag inside places the caret or selects).
 * - Esc, Ctrl+Enter, clicking outside the text or choosing another tool finishes.
 *
 * Typing goes into a hidden <textarea>, so the keyboard, IME, clipboard and
 * the textarea's own undo all work as usual. Every change redraws the layer
 * on the canvas at once (render/text-rasterizer.ts); the caret, selection and
 * box are drawn on the overlay. One editing session is one undo step.
 *
 * Changing the font, size, style, alignment or colour applies to the text
 * being edited, or to the active text layer when nothing is being edited.
 */
import { findLayerById, type ImageDocument, type LayerId, type TextAlignment, type TextLayerContent, type TextStyle } from "../document/document-model";
import type { DocumentStore } from "../document/document-store";
import { formatHexColor, parseHexColor } from "../document/flood-fill";
import type { Point, Rect } from "../document/geometry";
import { createNextLayerName, insertLayerAbove, isLayerEffectivelyLocked, removeLayer, setActiveLayer } from "../document/layer-operations";
import {
  computeCaretPosition,
  computeSelectionRects,
  findCaretIndexAtPoint,
  type TextLayout,
} from "../document/text-layout";
import {
  createTextLayer,
  findTextLayerAtPoint,
  isTextLayer,
  mapDocumentPointToText,
  mapTextPointToDocument,
  redrawTextLayer,
  type TextLayer,
} from "../document/text-layer-operations";
import type { WebGLRenderer } from "../render/webgl-renderer";
import { createTextMeasurer, layoutTextContent, rasterizeText, type TextMeasurer } from "../render/text-rasterizer";
import { DEFAULT_TEXT_FONT, loadInstalledFontFamilies, populateFontSelect, selectFontFamily } from "./font-list";
import { readWholeNumberInput } from "./form-inputs";
import type { CanvasToolInteraction } from "./selection-interaction";
import type { StatusMessageKind } from "./status-bar";
import type { ToolKind } from "./tool-state";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const DEFAULT_FONT_SIZE_PX = 48;
const MAX_FONT_SIZE_PX = 2000;
/** A drag shorter than this (screen pixels) is a click: point text instead of a box. */
const CLICK_DISTANCE_PX = 4;
/** Longest automatic layer name, taken from the text. */
const MAX_LAYER_NAME_LENGTH = 40;

/** What the Text tool needs from the app. */
export interface TextInteractionHooks {
  /** Shows a message in the status bar. */
  showMessage(message: string, kind?: StatusMessageKind): void;
  /** @returns A new, unused pixel source id. */
  allocatePixelSourceId(): string;
  /** Redraws the canvas and overlay (caret moves without a document change). */
  requestRender(): void;
}

/** Text being edited. */
interface TextEditSession {
  /** Null until the first character makes the layer. */
  layerId: LayerId | null;
  /** Where a new layer's text space (0, 0) lands on the canvas. */
  readonly anchor: Point;
  /** Null for point text; the wrap width for a text box. */
  readonly boxWidth: number | null;
  /** All changes of one session share this key, so they undo as one step. */
  readonly coalesceKey: string;
}

/** A pointer drag in progress. */
type TextDrag = { readonly kind: "create"; readonly start: Point; current: Point } | { readonly kind: "select"; readonly anchorIndex: number };

/** Text-space geometry of the session, for the overlay and hit testing. */
interface SessionGeometry {
  readonly content: Pick<TextLayerContent, "text" | "style" | "boxWidth">;
  readonly measurer: TextMeasurer;
  readonly layout: TextLayout;
  readonly toDocument: (textPoint: Point) => Point | null;
  readonly toText: (documentPoint: Point) => Point | null;
}

export class TextInteraction implements CanvasToolInteraction {
  private session: TextEditSession | null = null;
  private drag: TextDrag | null = null;
  private sessionSequence = 0;
  /** True while this tool changes the document, so its own changes don't end the session. */
  private isApplyingOwnChange = false;
  /** Screen zoom at the last overlay draw, to tell a click from a drag. */
  private lastZoom = 1;
  private readonly textInput: HTMLTextAreaElement;

  /**
   * @param store - Document store.
   * @param renderer - Uploads the drawn text.
   * @param optionsBar - Holds the text options and the shared colour swatch.
   * @param container - The viewport element; the hidden text input lives in it.
   * @param getTool - Returns the active tool.
   * @param hooks - App services.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly renderer: WebGLRenderer,
    private readonly optionsBar: HTMLElement,
    container: HTMLElement,
    private readonly getTool: () => ToolKind,
    private readonly hooks: TextInteractionHooks,
  ) {
    this.textInput = this.createTextInput(container);
    this.attachOptionHandlers();
    this.store.subscribe((document) => this.handleDocumentChanged(document));
    void this.loadFonts();
  }

  handlesTool(tool: ToolKind): boolean {
    return tool === "text";
  }

  /** @returns True while text is being edited (the hidden input owns the keyboard). */
  isEditing(): boolean {
    return this.session !== null;
  }

  pointerDown(documentPoint: Point, event: PointerEvent): boolean {
    if (this.session) {
      const caretIndex = this.findCaretIndexInSession(documentPoint);
      if (caretIndex === null) {
        // A click outside the text finishes it, and does nothing else.
        this.finishSession();
        return false;
      }
      const anchorIndex = event.shiftKey ? this.textInput.selectionStart : caretIndex;
      this.setTextSelection(anchorIndex, caretIndex);
      this.drag = { kind: "select", anchorIndex };
      this.focusTextInput();
      return true;
    }
    const document = this.store.getDocument();
    const textLayer = findTextLayerAtPoint(document, documentPoint);
    if (textLayer) {
      if (isLayerEffectivelyLocked(document, textLayer.id)) {
        this.hooks.showMessage(`"${textLayer.name}" is locked.`, "warning");
        return false;
      }
      this.startEditingLayer(textLayer);
      const caretIndex = this.findCaretIndexInSession(documentPoint) ?? this.textInput.value.length;
      this.setTextSelection(caretIndex, caretIndex);
      this.drag = { kind: "select", anchorIndex: caretIndex };
      return true;
    }
    this.drag = { kind: "create", start: documentPoint, current: documentPoint };
    return true;
  }

  pointerMove(documentPoint: Point): void {
    const drag = this.drag;
    if (drag?.kind === "create") {
      drag.current = documentPoint;
    } else if (drag?.kind === "select") {
      const caretIndex = this.findCaretIndexInSession(documentPoint, true);
      if (caretIndex !== null) {
        this.setTextSelection(drag.anchorIndex, caretIndex);
      }
    }
  }

  pointerUp(documentPoint: Point): void {
    const drag = this.drag;
    this.drag = null;
    if (drag?.kind === "create") {
      this.startNewSession(drag.start, documentPoint);
    }
    if (this.session) {
      this.focusTextInput();
    }
  }

  keyDown(): boolean {
    // Typing goes to the hidden text input, which handles its own keys.
    return false;
  }

  cancel(): void {
    this.drag = null;
    // A tool change finishes the text; a cancelled pointer (while still on the Text tool) keeps it open.
    if (this.session && this.getTool() !== "text") {
      this.finishSession();
    }
  }

  drawOverlay(overlay: SVGSVGElement, documentToScreen: (documentPoint: Point) => Point, zoom: number): void {
    this.lastZoom = zoom;
    const drag = this.drag;
    if (drag?.kind === "create") {
      appendPolygon(overlay, rectCorners(normalizeRect(drag.start, drag.current)).map(documentToScreen), "text-create-box");
    }
    const geometry = this.session ? this.computeSessionGeometry() : null;
    if (!geometry) {
      return;
    }
    const mapRect = (textRect: Rect): Point[] | null => {
      const corners = rectCorners(textRect).map(geometry.toDocument);
      return corners.every((corner): corner is Point => corner !== null) ? corners.map(documentToScreen) : null;
    };
    const boxOutline = mapRect(this.computeEditBox(geometry));
    if (boxOutline) {
      appendPolygon(overlay, boxOutline, "text-box-outline");
    }
    const { selectionStart, selectionEnd } = this.textInput;
    for (const highlight of computeSelectionRects(geometry.layout, selectionStart, selectionEnd, geometry.measurer.measureWidth)) {
      const corners = mapRect(highlight);
      if (corners) {
        appendPolygon(overlay, corners, "text-selection-highlight");
      }
    }
    const caret = computeCaretPosition(geometry.layout, this.textInput.selectionEnd, geometry.measurer.measureWidth);
    const caretTop = geometry.toDocument({ x: caret.x, y: caret.top });
    const caretBottom = geometry.toDocument({ x: caret.x, y: caret.bottom });
    if (caretTop && caretBottom) {
      const screenTop = documentToScreen(caretTop);
      if (selectionStart === selectionEnd) {
        // A light halo under a dark line keeps the caret visible on any background.
        appendLine(overlay, screenTop, documentToScreen(caretBottom), "text-caret-halo");
        appendLine(overlay, screenTop, documentToScreen(caretBottom), "text-caret");
      }
      // Keep the hidden input at the caret so an IME window opens next to it.
      this.textInput.style.left = `${screenTop.x}px`;
      this.textInput.style.top = `${screenTop.y}px`;
    }
  }

  /**
   * Starts typing at a click (point text) or in a dragged box.
   * @param start - Where the press started.
   * @param end - Where it was released.
   */
  private startNewSession(start: Point, end: Point): void {
    const dragDistance = Math.hypot(end.x - start.x, end.y - start.y) * this.lastZoom;
    const isBox = dragDistance >= CLICK_DISTANCE_PX && Math.abs(end.x - start.x) * this.lastZoom >= CLICK_DISTANCE_PX;
    const box = normalizeRect(start, end);
    // Whole-pixel anchors keep the text sharp (no resampling between pixels).
    const anchor = isBox ? { x: Math.round(box.x), y: Math.round(box.y) } : { x: Math.round(start.x), y: Math.round(start.y) };
    this.session = { layerId: null, anchor, boxWidth: isBox ? Math.max(1, Math.round(box.width)) : null, coalesceKey: this.createCoalesceKey() };
    this.textInput.value = "";
    this.focusTextInput();
  }

  /**
   * Opens an existing text layer for editing and shows its style in the options bar.
   * @param layer - Text layer to edit.
   */
  private startEditingLayer(layer: TextLayer): void {
    this.applyOwnChange(() => this.store.applyChange((document) => setActiveLayer(document, layer.id), { recordHistory: false }));
    this.session = { layerId: layer.id, anchor: { x: 0, y: 0 }, boxWidth: layer.text.boxWidth, coalesceKey: this.createCoalesceKey() };
    this.textInput.value = layer.text.text;
    this.writeStyleToOptions(layer.text.style);
    this.focusTextInput();
  }

  /**
   * Ends editing. Text that ends up empty removes its layer (in the same undo step).
   */
  private finishSession(): void {
    const session = this.session;
    if (!session) {
      return;
    }
    this.session = null;
    this.drag = null;
    const layerId = session.layerId;
    if (layerId && this.textInput.value.trim() === "") {
      this.applyOwnChange(() => this.store.applyChange((document) => removeLayer(document, layerId), { coalesceKey: session.coalesceKey }));
    }
    this.textInput.value = "";
    this.textInput.blur();
    this.hooks.requestRender();
  }

  /**
   * Redraws the text being edited from the input and the options bar, as
   * part of the session's undo step. The first character creates the layer.
   */
  private applySessionText(): void {
    const session = this.session;
    if (!session) {
      return;
    }
    const content = { text: this.textInput.value, style: this.readStyleFromOptions(), boxWidth: session.boxWidth };
    if (session.layerId === null && content.text === "") {
      this.hooks.requestRender();
      return;
    }
    const drawn = this.drawText(content);
    if (!drawn) {
      return;
    }
    const layerId = session.layerId;
    if (layerId === null) {
      const layerName = createTextLayerName(this.store.getDocument(), content.text);
      const layer = createTextLayer(layerName, session.anchor, drawn.content, drawn.pixelSourceId);
      session.layerId = layer.id;
      this.applyOwnChange(() =>
        this.store.applyChange((document) => insertLayerAbove(document, layer, document.activeLayerId), { coalesceKey: session.coalesceKey }),
      );
    } else {
      this.applyOwnChange(() =>
        this.store.applyChange((document) => this.redrawWithName(document, layerId, drawn.content, drawn.pixelSourceId), {
          coalesceKey: session.coalesceKey,
        }),
      );
    }
  }

  /**
   * Restyles the active text layer when an option changes while nothing is
   * being edited. Consecutive option changes on one layer undo together.
   */
  private applyStyleToActiveLayer(): void {
    if (this.getTool() !== "text") {
      return;
    }
    const document = this.store.getDocument();
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (activeLayer?.kind !== "image" || !isTextLayer(activeLayer)) {
      return;
    }
    if (isLayerEffectivelyLocked(document, activeLayer.id)) {
      this.hooks.showMessage(`"${activeLayer.name}" is locked.`, "warning");
      return;
    }
    const drawn = this.drawText({ text: activeLayer.text.text, style: this.readStyleFromOptions(), boxWidth: activeLayer.text.boxWidth });
    if (drawn) {
      this.applyOwnChange(() =>
        this.store.applyChange((currentDocument) => redrawTextLayer(currentDocument, activeLayer.id, drawn.content, drawn.pixelSourceId), {
          coalesceKey: `text-style-${activeLayer.id}`,
        }),
      );
    }
  }

  /**
   * Draws text and uploads it as a new pixel source.
   * @returns The full content (with its raster rectangle) and the source id, or null after showing why it failed.
   */
  private drawText(content: Pick<TextLayerContent, "text" | "style" | "boxWidth">): { content: TextLayerContent; pixelSourceId: string } | null {
    try {
      const rasterized = rasterizeText(content, this.renderer.maxTextureSize);
      const pixelSourceId = this.hooks.allocatePixelSourceId();
      this.renderer.uploadRgbaBytes(pixelSourceId, rasterized.rasterRect.width, rasterized.rasterRect.height, rasterized.pixels);
      return { content: { ...content, rasterRect: rasterized.rasterRect }, pixelSourceId };
    } catch (error) {
      this.hooks.showMessage(`Could not draw the text: ${error instanceof Error ? error.message : String(error)}`, "error");
      return null;
    }
  }

  /**
   * Redraws a text layer and, while its name still follows its text, renames it to match.
   * @returns Updated document.
   */
  private redrawWithName(document: ImageDocument, layerId: LayerId, content: TextLayerContent, pixelSourceId: string): ImageDocument {
    const layer = findLayerById(document, layerId);
    const redrawn = redrawTextLayer(document, layerId, content, pixelSourceId);
    if (layer?.kind !== "image" || !isTextLayer(layer) || layer.name !== describeText(layer.text.text)) {
      return redrawn;
    }
    const newName = describeText(content.text);
    if (newName === "Text") {
      return redrawn;
    }
    return replaceLayerName(redrawn, layerId, newName);
  }

  /**
   * Text-space geometry of the session: the layout of what is typed, and
   * how text space maps to the canvas (through the layer's transform once it exists).
   */
  private computeSessionGeometry(): SessionGeometry | null {
    const session = this.session;
    if (!session) {
      return null;
    }
    const content = { text: this.textInput.value, style: this.readStyleFromOptions(), boxWidth: session.boxWidth };
    const measurer = createTextMeasurer(content.style);
    const layout = layoutTextContent(content, measurer);
    const layer = session.layerId ? findLayerById(this.store.getDocument(), session.layerId) : undefined;
    if (layer?.kind === "image" && isTextLayer(layer)) {
      return {
        content,
        measurer,
        layout,
        toDocument: (textPoint) => mapTextPointToDocument(layer, textPoint),
        toText: (documentPoint) => mapDocumentPointToText(layer, documentPoint),
      };
    }
    const { anchor } = session;
    return {
      content,
      measurer,
      layout,
      toDocument: (textPoint) => ({ x: anchor.x + textPoint.x, y: anchor.y + textPoint.y }),
      toText: (documentPoint) => ({ x: documentPoint.x - anchor.x, y: documentPoint.y - anchor.y }),
    };
  }

  /** @returns The outline shown while editing: the box for box text, the lines for point text. */
  private computeEditBox(geometry: SessionGeometry): Rect {
    const { layoutBox, lineHeight } = geometry.layout;
    return { ...layoutBox, height: Math.max(layoutBox.height, lineHeight) };
  }

  /**
   * @param documentPoint - Pointer position on the canvas.
   * @param clampToBox - True while dragging a selection: points outside still give the nearest index.
   * @returns The caret index under the point, or null when it is outside the text being edited.
   */
  private findCaretIndexInSession(documentPoint: Point, clampToBox = false): number | null {
    const geometry = this.computeSessionGeometry();
    const textPoint = geometry?.toText(documentPoint);
    if (!geometry || !textPoint) {
      return null;
    }
    const editBox = this.computeEditBox(geometry);
    const margin = geometry.layout.lineHeight / 2;
    const isInside =
      textPoint.x >= editBox.x - margin &&
      textPoint.x <= editBox.x + editBox.width + margin &&
      textPoint.y >= editBox.y - margin &&
      textPoint.y <= editBox.y + editBox.height + margin;
    if (!isInside && !clampToBox) {
      return null;
    }
    return findCaretIndexAtPoint(geometry.layout, textPoint, geometry.measurer.measureWidth);
  }

  /** Selects a range in the hidden input (anchor may be after the focus point). */
  private setTextSelection(anchorIndex: number, focusIndex: number): void {
    const direction = focusIndex < anchorIndex ? "backward" : "forward";
    this.textInput.setSelectionRange(Math.min(anchorIndex, focusIndex), Math.max(anchorIndex, focusIndex), direction);
    this.hooks.requestRender();
  }

  /**
   * Ends the session when something else changed the document (undo, the
   * Layers panel, another command), since the text may no longer match.
   * Otherwise shows the active text layer's style while the tool is active.
   */
  private handleDocumentChanged(document: ImageDocument): void {
    if (this.isApplyingOwnChange) {
      return;
    }
    if (this.session) {
      this.session = null;
      this.drag = null;
      this.textInput.value = "";
      this.textInput.blur();
    }
    if (this.getTool() === "text") {
      this.showActiveLayerStyle(document);
    }
  }

  /** Copies the active text layer's style into the options bar. */
  private showActiveLayerStyle(document: ImageDocument): void {
    const activeLayer = findLayerById(document, document.activeLayerId);
    if (activeLayer?.kind === "image" && isTextLayer(activeLayer)) {
      this.writeStyleToOptions(activeLayer.text.style);
    }
  }

  /** Runs a document change made by this tool without ending its own session. */
  private applyOwnChange(change: () => void): void {
    this.isApplyingOwnChange = true;
    try {
      change();
    } finally {
      this.isApplyingOwnChange = false;
    }
  }

  /** @returns The style the options bar describes. */
  private readStyleFromOptions(): TextStyle {
    const fontSelect = this.optionsBar.querySelector<HTMLSelectElement>("#text-font");
    const colorInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-color");
    const alignmentButton = this.optionsBar.querySelector<HTMLElement>("[data-text-align].selected");
    return {
      fontFamily: fontSelect?.value || DEFAULT_TEXT_FONT,
      fontSizePx: readWholeNumberInput(this.optionsBar.querySelector("#text-size"), 1, MAX_FONT_SIZE_PX, DEFAULT_FONT_SIZE_PX),
      bold: this.isToggleOn("#text-bold"),
      italic: this.isToggleOn("#text-italic"),
      alignment: (alignmentButton?.dataset.textAlign as TextAlignment | undefined) ?? "left",
      color: parseHexColor(colorInput?.value ?? "#000000"),
    };
  }

  /** Shows a style in the options bar (the colour goes to the shared swatch). */
  private writeStyleToOptions(style: TextStyle): void {
    const fontSelect = this.optionsBar.querySelector<HTMLSelectElement>("#text-font");
    if (fontSelect) {
      selectFontFamily(fontSelect, style.fontFamily);
    }
    const sizeInput = this.optionsBar.querySelector<HTMLInputElement>("#text-size");
    if (sizeInput) {
      sizeInput.value = String(style.fontSizePx);
    }
    this.setToggle("#text-bold", style.bold);
    this.setToggle("#text-italic", style.italic);
    for (const alignmentButton of this.optionsBar.querySelectorAll<HTMLElement>("[data-text-align]")) {
      alignmentButton.classList.toggle("selected", alignmentButton.dataset.textAlign === style.alignment);
    }
    const colorInput = this.optionsBar.querySelector<HTMLInputElement>("#fill-color");
    if (colorInput) {
      colorInput.value = formatHexColor(style.color);
    }
  }

  /** @returns Whether a toggle button is on. */
  private isToggleOn(selector: string): boolean {
    return this.optionsBar.querySelector(selector)?.getAttribute("aria-pressed") === "true";
  }

  /** Turns a toggle button on or off. */
  private setToggle(selector: string, isOn: boolean): void {
    const toggle = this.optionsBar.querySelector(selector);
    toggle?.setAttribute("aria-pressed", String(isOn));
    toggle?.classList.toggle("selected", isOn);
  }

  /** Wires the text options: any change restyles the text being edited, or the active text layer. */
  private attachOptionHandlers(): void {
    const applyStyleChange = (refocusText = true): void => {
      if (this.session) {
        this.applySessionText();
        if (refocusText) {
          this.focusTextInput();
        }
      } else {
        this.applyStyleToActiveLayer();
      }
    };
    this.optionsBar.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const toggle = target.closest<HTMLElement>("#text-bold, #text-italic");
      const alignmentButton = target.closest<HTMLElement>("[data-text-align]");
      if (toggle) {
        this.setToggle(`#${toggle.id}`, !this.isToggleOn(`#${toggle.id}`));
        applyStyleChange();
      } else if (alignmentButton) {
        for (const button of this.optionsBar.querySelectorAll<HTMLElement>("[data-text-align]")) {
          button.classList.toggle("selected", button === alignmentButton);
        }
        applyStyleChange();
      }
    });
    for (const selector of ["#text-font", "#text-size"]) {
      this.optionsBar.querySelector(selector)?.addEventListener("change", () => applyStyleChange());
    }
    const sizeInput = this.optionsBar.querySelector("#text-size");
    // The size spinner's arrows fire "input" on every step.
    sizeInput?.addEventListener("input", () => this.session && this.applySessionText());
    const colorInput = this.optionsBar.querySelector("#fill-color");
    // While the colour picker is open, keep it focused; give the text the keyboard back once it closes.
    colorInput?.addEventListener("input", () => this.getTool() === "text" && applyStyleChange(false));
    colorInput?.addEventListener("change", () => this.session && this.focusTextInput());
  }

  /** Fills the font list once the installed fonts are known. */
  private async loadFonts(): Promise<void> {
    const fontSelect = this.optionsBar.querySelector<HTMLSelectElement>("#text-font");
    if (!fontSelect) {
      return;
    }
    populateFontSelect(fontSelect, []);
    populateFontSelect(fontSelect, await loadInstalledFontFamilies());
  }

  /** Creates the hidden input that receives typing while text is edited. */
  private createTextInput(container: HTMLElement): HTMLTextAreaElement {
    const textInput = window.document.createElement("textarea");
    textInput.className = "text-tool-input";
    textInput.id = "text-tool-input";
    textInput.setAttribute("aria-label", "Text");
    textInput.spellcheck = false;
    textInput.addEventListener("input", () => this.applySessionText());
    textInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) {
        event.preventDefault();
        this.finishSession();
        return;
      }
      // Arrow keys and Home/End move the caret without an input event.
      window.requestAnimationFrame(() => this.hooks.requestRender());
    });
    textInput.addEventListener("select", () => this.hooks.requestRender());
    container.appendChild(textInput);
    return textInput;
  }

  /** Gives the hidden input the keyboard (after the press has finished moving focus). */
  private focusTextInput(): void {
    this.textInput.focus({ preventScroll: true });
    window.setTimeout(() => {
      if (this.session && window.document.activeElement !== this.textInput) {
        this.textInput.focus({ preventScroll: true });
      }
    }, 0);
    this.hooks.requestRender();
  }

  /** @returns A key unique to a new editing session. */
  private createCoalesceKey(): string {
    this.sessionSequence += 1;
    return `text-edit-${this.sessionSequence}`;
  }
}

/**
 * @param text - Layer text.
 * @returns The automatic layer name: the first line, shortened, or "Text".
 */
export function describeText(text: string): string {
  const firstLine = text.trim().split("\n")[0]?.trim() ?? "";
  if (firstLine === "") {
    return "Text";
  }
  return firstLine.length > MAX_LAYER_NAME_LENGTH ? `${firstLine.slice(0, MAX_LAYER_NAME_LENGTH - 1)}…` : firstLine;
}

/** @returns A name for a new text layer: its text, or "Text N". */
function createTextLayerName(document: ImageDocument, text: string): string {
  const name = describeText(text);
  return name === "Text" ? createNextLayerName(document, "Text") : name;
}

/** @returns The document with one layer renamed. */
function replaceLayerName(document: ImageDocument, layerId: LayerId, name: string): ImageDocument {
  const renameInNodes = (nodes: ImageDocument["layers"]): ImageDocument["layers"] =>
    nodes.map((node) => {
      if (node.id === layerId) {
        return { ...node, name };
      }
      return node.kind === "group" ? { ...node, children: renameInNodes(node.children) } : node;
    });
  return { ...document, layers: renameInNodes(document.layers) };
}

/** @returns The rectangle spanned by two points. */
function normalizeRect(first: Point, second: Point): Rect {
  return { x: Math.min(first.x, second.x), y: Math.min(first.y, second.y), width: Math.abs(second.x - first.x), height: Math.abs(second.y - first.y) };
}

/** @returns A rectangle's corners, clockwise from top-left. */
function rectCorners(rect: Rect): Point[] {
  return [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
}

/** Adds a closed polygon to the overlay. */
function appendPolygon(overlay: SVGSVGElement, screenPoints: readonly Point[], className: string): void {
  const polygon = window.document.createElementNS(SVG_NAMESPACE, "polygon");
  polygon.setAttribute("points", screenPoints.map((point) => `${point.x},${point.y}`).join(" "));
  polygon.setAttribute("class", className);
  overlay.appendChild(polygon);
}

/** Adds a line to the overlay. */
function appendLine(overlay: SVGSVGElement, from: Point, to: Point, className: string): void {
  const line = window.document.createElementNS(SVG_NAMESPACE, "line");
  line.setAttribute("x1", String(from.x));
  line.setAttribute("y1", String(from.y));
  line.setAttribute("x2", String(to.x));
  line.setAttribute("y2", String(to.y));
  line.setAttribute("class", className);
  overlay.appendChild(line);
}
