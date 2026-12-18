/**
 * Pointer handling for Quick Select (Shift+Q), the smart selection brush.
 *
 * Each dab grows out to the edges of the colour under its centre, within
 * the Reach circle (document/quick-select.ts). The selection updates live
 * while dragging, at most once per animation frame, and the whole stroke is
 * one undo step.
 *
 * - After the first stroke the tool keeps adding (no Shift needed) until
 *   another tool is chosen. Alt subtracts, Shift+Alt intersects.
 * - [ and ] change the size.
 * - Escape, a cancelled pointer or a tool switch mid-stroke keeps what the
 *   stroke has picked so far.
 */
import { DabSpacer } from "../document/selection-shapes";
import type { DocumentStore } from "../document/document-store";
import type { Point } from "../document/geometry";
import {
  DEFAULT_QUICK_SELECT_REACH,
  MAX_QUICK_SELECT_REACH,
  QuickSelectStroke,
  type QuickSelectSettings,
} from "../document/quick-select";
import { resolveCombineMode, type SelectionCombineMode, type SelectionMask } from "../document/selection-mask";
import { readWholeNumberInput, stepSizeInput } from "./form-inputs";
import type { SelectionController, SelectionOptions } from "./selection-controller";
import { appendCircle, type CanvasToolInteraction } from "./selection-interaction";
import type { ToolKind } from "./tool-state";

const DEFAULT_QUICK_SELECT_SIZE_PX = 30;
const MAX_QUICK_SELECT_SIZE_PX = 500;
/** Dab spacing as a fraction of the brush size (the same as Brush Select). */
const DAB_SPACING_FRACTION = 0.15;

/** A stroke in progress. */
interface ActiveQuickSelectStroke {
  readonly stroke: QuickSelectStroke;
  readonly spacer: DabSpacer;
  /** Selection when the stroke started: every frame re-merges the stroke with it. */
  readonly baseSelection: SelectionMask | null;
  readonly combineMode: SelectionCombineMode;
  readonly options: SelectionOptions;
  readonly coalesceKey: string;
  /** True when dabs changed the stroke since the selection was last shown. */
  hasUnshownChange: boolean;
  /** True once any dab picked something. */
  hasPickedAnything: boolean;
}

export class QuickSelectInteraction implements CanvasToolInteraction {
  private activeStroke: ActiveQuickSelectStroke | null = null;
  private hoverPoint: Point | null = null;
  /** Set after a stroke, until another tool is chosen: New mode then adds instead. */
  private isAutoAddArmed = false;
  private pendingFrameId: number | null = null;
  private strokeSequence = 0;

  /**
   * @param store - Document store (current selection, canvas size).
   * @param controller - Reads the selection options and the active layer, and stores each frame's selection.
   * @param optionsBar - Holds the Quick Select size and reach inputs.
   * @param getTool - Returns the active tool.
   */
  constructor(
    private readonly store: DocumentStore,
    private readonly controller: SelectionController,
    private readonly optionsBar: HTMLElement,
    private readonly getTool: () => ToolKind,
  ) {}

  handlesTool(tool: ToolKind): boolean {
    return tool === "quick-select";
  }

  pointerDown(documentPoint: Point, event: PointerEvent): boolean {
    const sampleSource = this.controller.readSampleSource();
    if (!sampleSource) {
      return false;
    }
    const document = this.store.getDocument();
    const options = this.controller.readOptions();
    const brushSize = this.readSize();
    const settings: QuickSelectSettings = {
      reachRadiusPx: (brushSize / 2) * this.readReach(),
      fillOptions: options.fillOptions,
      includeTransparentPixels: options.includeTransparentPixels,
      closeGapsPx: options.closeGapsPx,
    };
    this.strokeSequence += 1;
    this.activeStroke = {
      stroke: new QuickSelectStroke({ ...sampleSource, canvasWidth: document.widthPx, canvasHeight: document.heightPx }, settings),
      spacer: new DabSpacer(brushSize * DAB_SPACING_FRACTION),
      baseSelection: document.selection,
      combineMode: this.resolveStrokeMode(options.combineMode, event),
      options,
      coalesceKey: `quick-select-${this.strokeSequence}`,
      hasUnshownChange: false,
      hasPickedAnything: false,
    };
    this.addStrokePoint(documentPoint);
    this.showStroke(false);
    return true;
  }

  pointerMove(documentPoint: Point): void {
    this.hoverPoint = documentPoint;
    if (this.activeStroke) {
      this.addStrokePoint(documentPoint);
      this.requestFrame();
    }
  }

  pointerUp(documentPoint: Point): void {
    if (this.activeStroke) {
      this.addStrokePoint(documentPoint);
      this.finishStroke();
    }
  }

  keyDown(event: KeyboardEvent): boolean {
    if (event.key === "[" || event.key === "]") {
      stepSizeInput(this.sizeInput(), 1, MAX_QUICK_SELECT_SIZE_PX, DEFAULT_QUICK_SELECT_SIZE_PX, event.key === "]" ? 1 : -1);
      return true;
    }
    if (event.key === "Escape" && this.activeStroke) {
      this.finishStroke();
      return true;
    }
    return false;
  }

  cancel(): void {
    if (this.activeStroke) {
      this.finishStroke();
    }
    this.hoverPoint = null;
    // Auto-add lasts only while Quick Select stays the active tool.
    if (this.getTool() !== "quick-select") {
      this.isAutoAddArmed = false;
    }
  }

  drawOverlay(overlay: SVGSVGElement, documentToScreen: (documentPoint: Point) => Point, zoom: number): void {
    if (this.getTool() !== "quick-select" || !this.hoverPoint) {
      return;
    }
    const centre = documentToScreen(this.hoverPoint);
    const brushRadius = this.readSize() / 2;
    appendCircle(overlay, centre, Math.max(1, brushRadius * zoom), "brush-cursor");
    // A faint ring shows how far one dab may grow.
    if (this.readReach() > 1) {
      appendCircle(overlay, centre, Math.max(1, brushRadius * this.readReach() * zoom), "quick-select-reach");
    }
  }

  /**
   * New mode turns into Add after the first stroke (Photoshop's Quick
   * Select habit); modifiers and the other mode buttons work as usual.
   */
  private resolveStrokeMode(optionsMode: SelectionCombineMode, event: PointerEvent): SelectionCombineMode {
    const mode = resolveCombineMode(optionsMode, event.shiftKey, event.altKey);
    return mode === "replace" && this.isAutoAddArmed ? "add" : mode;
  }

  /** Places dabs along the path up to a pointer position and grows each one. */
  private addStrokePoint(documentPoint: Point): void {
    const activeStroke = this.activeStroke;
    if (!activeStroke) {
      return;
    }
    for (const dabCentre of activeStroke.spacer.addPoint(documentPoint)) {
      if (activeStroke.stroke.addDab(dabCentre)) {
        activeStroke.hasUnshownChange = true;
        activeStroke.hasPickedAnything = true;
      }
    }
  }

  /** Shows the stroke on the next animation frame (several pointer moves share one update). */
  private requestFrame(): void {
    if (this.pendingFrameId !== null) {
      return;
    }
    this.pendingFrameId = window.requestAnimationFrame(() => {
      this.pendingFrameId = null;
      this.showStroke(false);
    });
  }

  /**
   * Merges the stroke with the starting selection and stores it.
   * @param isFinal - True on release (also closes gaps against the starting selection).
   */
  private showStroke(isFinal: boolean): void {
    const activeStroke = this.activeStroke;
    if (!activeStroke) {
      return;
    }
    // A click that picked nothing still clears the selection in New mode, like Shaped Select.
    const mustShow = activeStroke.hasUnshownChange || (isFinal && (activeStroke.hasPickedAnything || activeStroke.combineMode === "replace"));
    if (!mustShow) {
      return;
    }
    activeStroke.hasUnshownChange = false;
    const { baseSelection, combineMode, options, coalesceKey } = activeStroke;
    this.controller.applyStrokePiece(baseSelection, activeStroke.stroke.getPiece(), combineMode, options, coalesceKey, isFinal);
  }

  /** Stores the final selection, arms auto-add and ends the stroke. */
  private finishStroke(): void {
    if (this.pendingFrameId !== null) {
      window.cancelAnimationFrame(this.pendingFrameId);
      this.pendingFrameId = null;
    }
    this.showStroke(true);
    this.activeStroke = null;
    this.isAutoAddArmed = true;
  }

  private sizeInput(): HTMLInputElement | null {
    return this.optionsBar.querySelector<HTMLInputElement>("#quick-select-size");
  }

  /** @returns Brush size (diameter) in canvas pixels. */
  private readSize(): number {
    return readWholeNumberInput(this.sizeInput(), 1, MAX_QUICK_SELECT_SIZE_PX, DEFAULT_QUICK_SELECT_SIZE_PX);
  }

  /** @returns Reach as a multiple of the brush radius (1 = the brush footprint only). */
  private readReach(): number {
    return readWholeNumberInput(this.optionsBar.querySelector("#quick-select-reach"), 1, MAX_QUICK_SELECT_REACH, DEFAULT_QUICK_SELECT_REACH);
  }
}
