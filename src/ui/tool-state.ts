/**
 * Which tool is active and how the Transform tool behaves. Kept separate from
 * the document because switching tools is not an edit and is never undone.
 * (Fill options live in their options-bar inputs and are read on each click.)
 */
export type ToolKind =
  | "move"
  | "pan"
  | "transform"
  | "crop"
  | "fill"
  | "color-select"
  | "shape-select"
  | "brush-select"
  | "quick-select"
  | "paint-brush"
  | "draw"
  | "eraser"
  | "text";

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
  private readonly listeners = new Set<ToolStateListener>();

  /** @returns The active tool. */
  getTool(): ToolKind {
    return this.activeTool;
  }

  /** @returns The Transform tool's mode. */
  getTransformMode(): TransformMode {
    return this.activeTransformMode;
  }

  /**
   * Activates a tool.
   * @param tool - Tool to activate.
   */
  setTool(tool: ToolKind): void {
    if (tool !== this.activeTool) {
      this.activeTool = tool;
      this.notifyListeners();
    }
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
