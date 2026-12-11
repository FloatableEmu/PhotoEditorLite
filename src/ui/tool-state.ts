/**
 * Which tool is active, how the Transform and Crop tools behave, and the
 * canvas crop rectangle being edited. Kept separate from the document because
 * none of this is an edit: switching tools or adjusting a crop box before
 * applying it is never undone.
 */
import type { Rect } from "../document/geometry";

export type ToolKind = "move" | "transform" | "crop";

/** What the Crop tool crops: the whole canvas, or the active layer. */
export type CropTarget = "canvas" | "layer";

/**
 * Transform modes, mirroring Photoshop's Edit > Transform submenu.
 * - free: handles resize, Ctrl+corner distorts, Ctrl+edge skews, outside rotates
 * - rotate: any handle drag rotates
 * - skew: edge handles slide their edge; corners resize
 * - distort: corners and edges move freely
 */
export type TransformMode = "free" | "rotate" | "skew" | "distort";

export type ToolStateListener = () => void;

export class ToolState {
  private activeTool: ToolKind = "move";
  private activeTransformMode: TransformMode = "free";
  private activeCropTarget: CropTarget = "canvas";
  /** Canvas crop box being edited, in document pixels; null when not cropping the canvas. */
  private pendingCanvasCrop: Rect | null = null;
  private readonly listeners = new Set<ToolStateListener>();

  /** @returns The active tool. */
  getTool(): ToolKind {
    return this.activeTool;
  }

  /** @returns The Transform tool's mode. */
  getTransformMode(): TransformMode {
    return this.activeTransformMode;
  }

  /** @returns What the Crop tool crops. */
  getCropTarget(): CropTarget {
    return this.activeCropTarget;
  }

  /** @returns The canvas crop box being edited, or null. */
  getPendingCanvasCrop(): Rect | null {
    return this.pendingCanvasCrop;
  }

  /**
   * Activates a tool. Leaving the Crop tool discards an unapplied crop box.
   * @param tool - Tool to activate.
   */
  setTool(tool: ToolKind): void {
    if (tool !== this.activeTool) {
      this.activeTool = tool;
      if (tool !== "crop") {
        this.pendingCanvasCrop = null;
      }
      this.notifyListeners();
    }
  }

  /**
   * Chooses what the Crop tool crops and activates it.
   * @param target - Canvas or layer.
   */
  setCropTarget(target: CropTarget): void {
    const changed = target !== this.activeCropTarget || this.activeTool !== "crop";
    this.activeCropTarget = target;
    this.activeTool = "crop";
    if (target !== "canvas") {
      this.pendingCanvasCrop = null;
    }
    if (changed) {
      this.notifyListeners();
    }
  }

  /**
   * Replaces the canvas crop box being edited.
   * @param cropRect - New box in document pixels, or null to clear it.
   */
  setPendingCanvasCrop(cropRect: Rect | null): void {
    this.pendingCanvasCrop = cropRect;
    this.notifyListeners();
  }

  /**
   * Selects a transform mode and activates the Transform tool.
   * @param mode - Mode to use.
   */
  setTransformMode(mode: TransformMode): void {
    const changed = mode !== this.activeTransformMode || this.activeTool !== "transform";
    this.activeTransformMode = mode;
    this.activeTool = "transform";
    if (changed) {
      this.notifyListeners();
    }
  }

  /**
   * @param listener - Called whenever the tool or mode changes.
   */
  subscribe(listener: ToolStateListener): void {
    this.listeners.add(listener);
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
