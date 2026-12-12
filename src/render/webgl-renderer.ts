/**
 * WebGL2 compositor. Owns all GPU resources: the shader programs, the unit
 * square geometry and one texture per pixel source.
 *
 * Memory policy: decoded images are uploaded once as straight-alpha RGBA8
 * textures and the CPU copy is released by the caller, so each image costs
 * width * height * 4 bytes of (GPU) memory once.
 */
import { computeUnitSquareToQuadMatrix, createQuadFromRect, type Matrix3, type Quad, type Rect } from "../document/geometry";
import type { ColorLayer, GroupLayer, ImageDocument, ImageLayer, LayerNode, PixelSourceId } from "../document/document-model";
import {
  CHECKERBOARD_FRAGMENT_SHADER,
  GROUP_COMPOSITE_FRAGMENT_SHADER,
  GROUP_COMPOSITE_VERTEX_SHADER,
  LAYER_FRAGMENT_SHADER,
  LAYER_VERTEX_SHADER,
  SOLID_COLOR_FRAGMENT_SHADER,
} from "./shaders";
import { convertPremultipliedFloatToStraightBytes, unpremultiplyBytesInPlace } from "./pixel-conversion";
import type { ViewTransform } from "./view-transform";

/** GPU-side record for one decoded image. */
interface PixelSourceEntry {
  readonly texture: WebGLTexture;
  readonly width: number;
  readonly height: number;
}

/** Affine document -> clip mapping packed as (scaleX, scaleY, offsetX, offsetY). */
type DocumentToClip = readonly [number, number, number, number];

/** Render target precision used for export. */
export type ExportPrecision = "float32" | "float16" | "byte";

/** Opacity multiplier for the cropped-away parts shown while cropping a layer. */
const CROP_PREVIEW_OPACITY = 0.3;

/** Viewport-only hint: show the whole source of one layer faintly behind its crop. */
export interface LayerCropPreview {
  readonly layerId: string;
  /** Where the full, uncropped source image would sit, in document pixels. */
  readonly fullSourceQuad: Quad;
}

/** Edge length of the square tiles used for export rendering. */
const EXPORT_TILE_SIZE = 1024;

/** Background colour outside the document bounds. */
const WORKSPACE_BACKGROUND = [0.082, 0.082, 0.082, 1] as const;

/** Uniform locations for the layer program. */
interface LayerProgramUniforms {
  readonly unitToDocument: WebGLUniformLocation;
  readonly documentToClip: WebGLUniformLocation;
  readonly sourceTexture: WebGLUniformLocation;
  readonly sourceCrop: WebGLUniformLocation;
  readonly opacity: WebGLUniformLocation;
}

/** Uniform locations for the colour layer program. */
interface SolidColorProgramUniforms {
  readonly unitToDocument: WebGLUniformLocation;
  readonly documentToClip: WebGLUniformLocation;
  readonly color: WebGLUniformLocation;
  readonly opacity: WebGLUniformLocation;
}

/** Uniform locations for the group composite program. */
interface GroupCompositeProgramUniforms {
  readonly groupTexture: WebGLUniformLocation;
  readonly opacity: WebGLUniformLocation;
}

/** An off-screen colour target (framebuffer + texture). */
interface RenderTarget {
  readonly framebuffer: WebGLFramebuffer;
  readonly texture: WebGLTexture;
  readonly width: number;
  readonly height: number;
  readonly internalFormat: number;
}

/** Everything a layer-tree draw needs to know about where it is drawing. */
interface DrawContext {
  readonly document: ImageDocument;
  readonly documentToClip: DocumentToClip;
  readonly cropPreview: LayerCropPreview | null;
  /** Framebuffer the current level draws into (null = the screen). */
  readonly framebuffer: WebGLFramebuffer | null;
  /** Size of that target, which every nested group target matches. */
  readonly targetWidth: number;
  readonly targetHeight: number;
  /** Format for nested group targets (float for export precision). */
  readonly groupTargetFormat: number;
  /** Which pool of reusable group targets to use. */
  readonly groupTargetPool: RenderTarget[];
  /** Nesting depth of isolated groups; selects the pool entry. */
  readonly groupDepth: number;
}

/** Uniform locations for the checkerboard program. */
interface CheckerboardProgramUniforms {
  readonly unitToDocument: WebGLUniformLocation;
  readonly documentToClip: WebGLUniformLocation;
  readonly squareSizePx: WebGLUniformLocation;
}

export class WebGLRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly layerProgram: WebGLProgram;
  private readonly layerUniforms: LayerProgramUniforms;
  private readonly checkerboardProgram: WebGLProgram;
  private readonly checkerboardUniforms: CheckerboardProgramUniforms;
  private readonly solidColorProgram: WebGLProgram;
  private readonly solidColorUniforms: SolidColorProgramUniforms;
  private readonly groupCompositeProgram: WebGLProgram;
  private readonly groupCompositeUniforms: GroupCompositeProgramUniforms;
  /** Reusable off-screen targets for groups with opacity below 1, one per nesting depth. */
  private readonly viewportGroupTargets: RenderTarget[] = [];
  private readonly unitSquareVertexArray: WebGLVertexArrayObject;
  private readonly pixelSources = new Map<PixelSourceId, PixelSourceEntry>();
  private contextLost = false;

  /** Largest texture edge the GPU accepts; bigger images must be downscaled. */
  readonly maxTextureSize: number;
  /** Precision available for export rendering. */
  readonly exportPrecision: ExportPrecision;

  /**
   * @param canvas - Canvas to render the viewport into.
   * @throws If WebGL2 is unavailable or shaders fail to compile.
   */
  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error("WebGL2 is not available on this system.");
    }
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.exportPrecision = detectExportPrecision(gl);

    this.layerProgram = linkProgram(gl, LAYER_VERTEX_SHADER, LAYER_FRAGMENT_SHADER);
    this.layerUniforms = {
      unitToDocument: requireUniform(gl, this.layerProgram, "uUnitToDocument"),
      documentToClip: requireUniform(gl, this.layerProgram, "uDocumentToClip"),
      sourceTexture: requireUniform(gl, this.layerProgram, "uSourceTexture"),
      sourceCrop: requireUniform(gl, this.layerProgram, "uSourceCrop"),
      opacity: requireUniform(gl, this.layerProgram, "uOpacity"),
    };
    this.checkerboardProgram = linkProgram(gl, LAYER_VERTEX_SHADER, CHECKERBOARD_FRAGMENT_SHADER);
    this.checkerboardUniforms = {
      unitToDocument: requireUniform(gl, this.checkerboardProgram, "uUnitToDocument"),
      documentToClip: requireUniform(gl, this.checkerboardProgram, "uDocumentToClip"),
      squareSizePx: requireUniform(gl, this.checkerboardProgram, "uSquareSizePx"),
    };
    this.solidColorProgram = linkProgram(gl, LAYER_VERTEX_SHADER, SOLID_COLOR_FRAGMENT_SHADER);
    this.solidColorUniforms = {
      unitToDocument: requireUniform(gl, this.solidColorProgram, "uUnitToDocument"),
      documentToClip: requireUniform(gl, this.solidColorProgram, "uDocumentToClip"),
      color: requireUniform(gl, this.solidColorProgram, "uColor"),
      opacity: requireUniform(gl, this.solidColorProgram, "uOpacity"),
    };
    this.groupCompositeProgram = linkProgram(gl, GROUP_COMPOSITE_VERTEX_SHADER, GROUP_COMPOSITE_FRAGMENT_SHADER);
    this.groupCompositeUniforms = {
      groupTexture: requireUniform(gl, this.groupCompositeProgram, "uGroupTexture"),
      opacity: requireUniform(gl, this.groupCompositeProgram, "uOpacity"),
    };
    this.unitSquareVertexArray = this.createUnitSquareGeometry();

    canvas.addEventListener("webglcontextlost", (event) => {
      // Textures are gone after a context loss. Re-import is required until
      // CPU-side recovery is implemented (see known limitations).
      event.preventDefault();
      this.contextLost = true;
    });
  }

  /** @returns True after the GPU context was lost (driver reset, etc.). */
  isContextLost(): boolean {
    return this.contextLost;
  }

  /**
   * Uploads a decoded image as a straight-alpha RGBA8 texture.
   * The caller should close() the bitmap afterwards to free its CPU memory.
   * @param sourceId - Id the document will reference.
   * @param image - Decoded image (decoded with premultiplyAlpha: "none").
   */
  uploadImageBitmap(sourceId: PixelSourceId, image: ImageBitmap): void {
    const texture = this.allocateSourceTexture(image.width, image.height);
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, 0, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, image);
    this.pixelSources.set(sourceId, { texture, width: image.width, height: image.height });
  }

  /**
   * Uploads raw straight-alpha RGBA bytes as a texture.
   * @param sourceId - Id the document will reference.
   * @param width - Width in pixels.
   * @param height - Height in pixels.
   * @param rgbaBytes - width * height * 4 bytes, rows top to bottom.
   */
  uploadRgbaBytes(sourceId: PixelSourceId, width: number, height: number, rgbaBytes: Uint8Array): void {
    const texture = this.allocateSourceTexture(width, height);
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, 0, 0, width, height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, rgbaBytes);
    this.pixelSources.set(sourceId, { texture, width, height });
  }

  /**
   * Creates a fully transparent pixel source without allocating CPU memory:
   * WebGL zero-fills new texture storage, and zero is transparent black.
   * @param sourceId - Id the document will reference.
   * @param width - Width in pixels.
   * @param height - Height in pixels.
   */
  createTransparentPixelSource(sourceId: PixelSourceId, width: number, height: number): void {
    const texture = this.allocateSourceTexture(width, height);
    this.pixelSources.set(sourceId, { texture, width, height });
  }

  /**
   * Copies a pixel source back to CPU memory, exactly as uploaded
   * (straight alpha, rows top to bottom). Used by the paint bucket, which
   * needs the layer's own pixels. The caller owns the returned buffer and
   * should drop it as soon as possible: it costs width * height * 4 bytes.
   * @param sourceId - Source to read.
   * @returns The pixels, or null when the source is unknown.
   */
  readPixelSource(sourceId: PixelSourceId): { width: number; height: number; pixels: Uint8Array } | null {
    const entry = this.pixelSources.get(sourceId);
    if (!entry) {
      return null;
    }
    const pixels = this.readPixelRect(sourceId, { x: 0, y: 0, width: entry.width, height: entry.height });
    return pixels ? { width: entry.width, height: entry.height, pixels } : null;
  }

  /**
   * Reads one rectangle of a pixel source, exactly as stored (straight alpha,
   * rows top to bottom). Used to save and swap undo patches.
   * @param sourceId - Source to read.
   * @param rect - Integer rectangle inside the source.
   * @returns rect.width * rect.height * 4 bytes, or null when the source is unknown.
   */
  readPixelRect(sourceId: PixelSourceId, rect: Rect): Uint8Array | null {
    const entry = this.pixelSources.get(sourceId);
    if (!entry) {
      return null;
    }
    const gl = this.gl;
    const framebuffer = gl.createFramebuffer();
    if (!framebuffer) {
      throw new Error("Could not allocate a framebuffer to read layer pixels.");
    }
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, entry.texture, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Layer pixels cannot be read (framebuffer status 0x${status.toString(16)}).`);
      }
      const pixels = new Uint8Array(rect.width * rect.height * 4);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.readPixels(rect.x, rect.y, rect.width, rect.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(framebuffer);
    }
  }

  /**
   * Overwrites one rectangle of a pixel source in place. Only for edits that
   * record an undo patch: every history step sharing this source sees the change.
   * @param sourceId - Source to change.
   * @param rect - Integer rectangle inside the source.
   * @param rgbaBytes - rect.width * rect.height * 4 straight-alpha bytes, rows top to bottom.
   */
  writePixelRect(sourceId: PixelSourceId, rect: Rect, rgbaBytes: Uint8Array): void {
    const entry = this.pixelSources.get(sourceId);
    if (!entry) {
      return;
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, entry.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, rect.x, rect.y, rect.width, rect.height, gl.RGBA, gl.UNSIGNED_BYTE, rgbaBytes);
  }

  /**
   * Frees textures that no longer appear in the given set.
   * @param referencedSourceIds - Sources still in use.
   */
  releaseUnreferencedSources(referencedSourceIds: ReadonlySet<PixelSourceId>): void {
    for (const [sourceId, entry] of this.pixelSources) {
      if (!referencedSourceIds.has(sourceId)) {
        this.gl.deleteTexture(entry.texture);
        this.pixelSources.delete(sourceId);
      }
    }
  }

  /**
   * Bytes held by layer textures (estimate of GPU memory in use).
   * @param excludedSourceIds - Sources not to count, e.g. those the current document uses.
   * @returns Total bytes.
   */
  getPixelMemoryBytes(excludedSourceIds: ReadonlySet<PixelSourceId> = new Set()): number {
    let totalBytes = 0;
    for (const [sourceId, entry] of this.pixelSources) {
      if (!excludedSourceIds.has(sourceId)) {
        totalBytes += entry.width * entry.height * 4;
      }
    }
    return totalBytes;
  }

  /**
   * Draws the viewport: workspace background, checkerboard under the
   * document bounds, then every visible layer bottom to top.
   * @param document - Document to draw.
   * @param view - View transform in CSS pixels.
   * @param devicePixelRatio - CSS to device pixel ratio.
   * @param cropPreview - While cropping a layer, shows its cropped-away parts faintly.
   */
  renderViewport(
    document: ImageDocument,
    view: ViewTransform,
    devicePixelRatio: number,
    cropPreview: LayerCropPreview | null = null,
  ): void {
    if (this.contextLost) {
      return;
    }
    const gl = this.gl;
    const deviceWidth = this.canvas.width;
    const deviceHeight = this.canvas.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, deviceWidth, deviceHeight);
    gl.clearColor(...WORKSPACE_BACKGROUND);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const zoomDevice = view.zoom * devicePixelRatio;
    const documentToClip: DocumentToClip = [
      (2 * zoomDevice) / deviceWidth,
      (-2 * zoomDevice) / deviceHeight,
      (2 * view.offsetX * devicePixelRatio) / deviceWidth - 1,
      1 - (2 * view.offsetY * devicePixelRatio) / deviceHeight,
    ];
    this.drawCheckerboard(document, documentToClip, 8 * devicePixelRatio);
    this.drawLayers({
      document,
      documentToClip,
      cropPreview,
      framebuffer: null,
      targetWidth: deviceWidth,
      targetHeight: deviceHeight,
      groupTargetFormat: gl.RGBA8,
      groupTargetPool: this.viewportGroupTargets,
      groupDepth: 0,
    });
  }

  /**
   * Renders the full document at 1:1 resolution with a transparent
   * background and returns straight-alpha RGBA bytes (rows top to bottom).
   * Rendering is tiled so GPU memory stays bounded for large documents.
   * @param document - Document to render.
   * @returns width * height * 4 bytes.
   */
  renderDocumentToStraightRgba(document: ImageDocument): Uint8Array {
    return this.renderRegionToStraightRgba(document, { x: 0, y: 0, width: document.widthPx, height: document.heightPx });
  }

  /**
   * Renders any whole-pixel rectangle of the document, also outside the
   * canvas (used by Merge layers, which keeps pixels past the canvas edge),
   * at 1:1 as straight-alpha RGBA8. Colour layers still cover only the canvas.
   * @param document - Document to render.
   * @param region - Rectangle in document pixels (whole numbers).
   * @returns region.width * region.height * 4 bytes, rows top to bottom.
   */
  renderRegionToStraightRgba(document: ImageDocument, region: Rect): Uint8Array {
    const outputPixels = new Uint8Array(region.width * region.height * 4);
    const isFloatTarget = this.exportPrecision !== "byte";
    const tileFloatBuffer = isFloatTarget ? new Float32Array(EXPORT_TILE_SIZE * EXPORT_TILE_SIZE * 4) : null;
    const tileByteBuffer = isFloatTarget ? null : new Uint8Array(EXPORT_TILE_SIZE * EXPORT_TILE_SIZE * 4);
    this.renderRegionInTiles(document, region, (tile) => {
      this.copyTileIntoOutput(
        // Tile position relative to the region's top-left corner.
        { tileX: tile.x - region.x, tileY: tile.y - region.y, tileWidth: tile.width, tileHeight: tile.height, documentWidth: region.width },
        outputPixels,
        tileFloatBuffer,
        tileByteBuffer,
      );
    });
    return outputPixels;
  }

  /**
   * Finds the bounding box of every non-transparent rendered pixel inside a
   * search region, which may extend beyond the canvas. Used by "crop to
   * visible content". Only alpha is inspected; nothing is kept in memory
   * beyond one tile.
   * @param document - Document to render.
   * @param searchRegion - Region in document pixels (whole numbers).
   * @returns Tight bounds in document pixels, or null when everything is transparent.
   */
  findVisibleContentBounds(document: ImageDocument, searchRegion: Rect): Rect | null {
    const gl = this.gl;
    const isFloatTarget = this.exportPrecision !== "byte";
    const tileFloatBuffer = isFloatTarget ? new Float32Array(EXPORT_TILE_SIZE * EXPORT_TILE_SIZE * 4) : null;
    const tileByteBuffer = isFloatTarget ? null : new Uint8Array(EXPORT_TILE_SIZE * EXPORT_TILE_SIZE * 4);
    // Half of one 8-bit step: anything that would export with alpha >= 1 counts.
    const alphaThreshold = 0.5 / 255;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    this.renderRegionInTiles(document, searchRegion, (tile) => {
      const pixelCount = tile.width * tile.height;
      if (tileFloatBuffer) {
        gl.readPixels(0, 0, tile.width, tile.height, gl.RGBA, gl.FLOAT, tileFloatBuffer);
      } else {
        gl.readPixels(0, 0, tile.width, tile.height, gl.RGBA, gl.UNSIGNED_BYTE, tileByteBuffer!);
      }
      for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
        const alpha = tileFloatBuffer ? tileFloatBuffer[pixelIndex * 4 + 3]! : tileByteBuffer![pixelIndex * 4 + 3]! / 255;
        if (alpha < alphaThreshold) {
          continue;
        }
        const pixelX = tile.x + (pixelIndex % tile.width);
        const pixelY = tile.y + Math.floor(pixelIndex / tile.width);
        minX = Math.min(minX, pixelX);
        minY = Math.min(minY, pixelY);
        maxX = Math.max(maxX, pixelX);
        maxY = Math.max(maxY, pixelY);
      }
    });
    return Number.isFinite(minX) ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null;
  }

  /**
   * Renders a document region tile by tile into an off-screen target and
   * calls back after each tile, while that tile is still bound for readPixels.
   * GL row 0 (bottom) maps to the tile's top document row, so readPixels
   * returns rows already in top-to-bottom document order.
   * @param document - Document to render (transparent background).
   * @param region - Region in document pixels (whole numbers).
   * @param onTileRendered - Receives the tile's document position and size.
   */
  private renderRegionInTiles(document: ImageDocument, region: Rect, onTileRendered: (tile: Rect) => void): void {
    if (this.contextLost) {
      throw new Error("The graphics context was lost. Please restart the app and re-import your images.");
    }
    const gl = this.gl;
    const tileFormat = this.getExportTargetFormat();
    const tileTarget = this.createRenderTarget(EXPORT_TILE_SIZE, EXPORT_TILE_SIZE, tileFormat);
    // Group targets for export match the tile's precision; freed when the export ends.
    const exportGroupTargets: RenderTarget[] = [];
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, tileTarget.framebuffer);
      for (let tileY = region.y; tileY < region.y + region.height; tileY += EXPORT_TILE_SIZE) {
        for (let tileX = region.x; tileX < region.x + region.width; tileX += EXPORT_TILE_SIZE) {
          const tileWidth = Math.min(EXPORT_TILE_SIZE, region.x + region.width - tileX);
          const tileHeight = Math.min(EXPORT_TILE_SIZE, region.y + region.height - tileY);
          gl.viewport(0, 0, tileWidth, tileHeight);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const documentToClip: DocumentToClip = [
            2 / tileWidth,
            2 / tileHeight,
            -1 - (2 * tileX) / tileWidth,
            -1 - (2 * tileY) / tileHeight,
          ];
          this.drawLayers({
            document,
            documentToClip,
            cropPreview: null,
            framebuffer: tileTarget.framebuffer,
            targetWidth: tileWidth,
            targetHeight: tileHeight,
            groupTargetFormat: tileFormat,
            groupTargetPool: exportGroupTargets,
            groupDepth: 0,
          });
          onTileRendered({ x: tileX, y: tileY, width: tileWidth, height: tileHeight });
        }
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (const target of [tileTarget, ...exportGroupTargets]) {
        gl.deleteFramebuffer(target.framebuffer);
        gl.deleteTexture(target.texture);
      }
    }
  }

  /**
   * Reads the current tile back and writes its rows into the output image.
   */
  private copyTileIntoOutput(
    tile: { tileX: number; tileY: number; tileWidth: number; tileHeight: number; documentWidth: number },
    outputPixels: Uint8Array,
    tileFloatBuffer: Float32Array | null,
    tileByteBuffer: Uint8Array | null,
  ): void {
    const gl = this.gl;
    const { tileX, tileY, tileWidth, tileHeight, documentWidth } = tile;
    if (tileFloatBuffer) {
      gl.readPixels(0, 0, tileWidth, tileHeight, gl.RGBA, gl.FLOAT, tileFloatBuffer);
      for (let rowIndex = 0; rowIndex < tileHeight; rowIndex += 1) {
        const rowFloats = tileFloatBuffer.subarray(rowIndex * tileWidth * 4, (rowIndex + 1) * tileWidth * 4);
        const destinationOffset = ((tileY + rowIndex) * documentWidth + tileX) * 4;
        convertPremultipliedFloatToStraightBytes(rowFloats, outputPixels, destinationOffset, tileWidth);
      }
      return;
    }
    const byteBuffer = tileByteBuffer!.subarray(0, tileWidth * tileHeight * 4);
    gl.readPixels(0, 0, tileWidth, tileHeight, gl.RGBA, gl.UNSIGNED_BYTE, byteBuffer);
    unpremultiplyBytesInPlace(byteBuffer);
    for (let rowIndex = 0; rowIndex < tileHeight; rowIndex += 1) {
      const destinationOffset = ((tileY + rowIndex) * documentWidth + tileX) * 4;
      outputPixels.set(byteBuffer.subarray(rowIndex * tileWidth * 4, (rowIndex + 1) * tileWidth * 4), destinationOffset);
    }
  }

  /**
   * Draws the whole layer tree, bottom to top, with premultiplied blending.
   * @param context - Target, view mapping and group-target pool.
   */
  private drawLayers(context: DrawContext): void {
    this.drawNodes(context.document.layers, context);
    this.gl.bindVertexArray(null);
  }

  /**
   * Draws a list of sibling nodes, bottom to top.
   * Groups at full opacity are drawn straight through (same result, no extra
   * memory). Groups below full opacity are drawn into an off-screen target
   * first and then composited once, so their members do not show through
   * each other (like Photoshop).
   */
  private drawNodes(nodes: readonly LayerNode[], context: DrawContext): void {
    for (const node of nodes) {
      if (!node.visible || node.opacity <= 0) {
        continue;
      }
      if (node.kind === "group") {
        if (node.opacity >= 1) {
          this.drawNodes(node.children, context);
        } else {
          this.drawIsolatedGroup(node, context);
        }
        continue;
      }
      if (node.kind === "color") {
        this.drawColorLayer(node, context);
        continue;
      }
      if (context.cropPreview && node.id === context.cropPreview.layerId) {
        // The whole source image, faint, in the layer's own stack position.
        this.drawImageLayer(
          {
            ...node,
            cornerQuad: context.cropPreview.fullSourceQuad,
            sourceCrop: { x: 0, y: 0, width: node.sourceWidth, height: node.sourceHeight },
            opacity: node.opacity * CROP_PREVIEW_OPACITY,
          },
          context,
        );
      }
      this.drawImageLayer(node, context);
    }
  }

  /** Renders a group off-screen, then blends it into the current target at the group's opacity. */
  private drawIsolatedGroup(group: GroupLayer, context: DrawContext): void {
    const gl = this.gl;
    const groupTarget = this.acquireGroupTarget(context);
    gl.bindFramebuffer(gl.FRAMEBUFFER, groupTarget.framebuffer);
    gl.viewport(0, 0, context.targetWidth, context.targetHeight);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.drawNodes(group.children, { ...context, framebuffer: groupTarget.framebuffer, groupDepth: context.groupDepth + 1 });

    gl.bindFramebuffer(gl.FRAMEBUFFER, context.framebuffer);
    gl.viewport(0, 0, context.targetWidth, context.targetHeight);
    gl.useProgram(this.groupCompositeProgram);
    gl.bindVertexArray(this.unitSquareVertexArray);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, groupTarget.texture);
    gl.uniform1i(this.groupCompositeUniforms.groupTexture, 0);
    gl.uniform1f(this.groupCompositeUniforms.opacity, group.opacity);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Returns the pooled off-screen target for the current group depth,
   * (re)creating it when the target size or format changed.
   */
  private acquireGroupTarget(context: DrawContext): RenderTarget {
    const pooled = context.groupTargetPool[context.groupDepth];
    const fits =
      pooled &&
      pooled.width >= context.targetWidth &&
      pooled.height >= context.targetHeight &&
      pooled.internalFormat === context.groupTargetFormat &&
      // The composite shader reads texel = fragment, so the target must match exactly.
      pooled.width === context.targetWidth &&
      pooled.height === context.targetHeight;
    if (pooled && fits) {
      return pooled;
    }
    if (pooled) {
      this.gl.deleteFramebuffer(pooled.framebuffer);
      this.gl.deleteTexture(pooled.texture);
    }
    const created = this.createRenderTarget(context.targetWidth, context.targetHeight, context.groupTargetFormat);
    context.groupTargetPool[context.groupDepth] = created;
    return created;
  }

  /** Draws a colour layer over the whole canvas. */
  private drawColorLayer(layer: ColorLayer, context: DrawContext): void {
    const gl = this.gl;
    const canvasQuad = createQuadFromRect({ x: 0, y: 0, width: context.document.widthPx, height: context.document.heightPx });
    const unitToDocument = computeUnitSquareToQuadMatrix(canvasQuad);
    if (!unitToDocument) {
      return;
    }
    gl.useProgram(this.solidColorProgram);
    gl.bindVertexArray(this.unitSquareVertexArray);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4fv(this.solidColorUniforms.documentToClip, context.documentToClip);
    gl.uniformMatrix3fv(this.solidColorUniforms.unitToDocument, true, toFloat32Matrix(unitToDocument));
    const { red, green, blue, alpha } = layer.color;
    gl.uniform4f(this.solidColorUniforms.color, red / 255, green / 255, blue / 255, alpha / 255);
    gl.uniform1f(this.solidColorUniforms.opacity, layer.opacity);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Draws one image layer if its geometry is valid.
   * @param layer - Layer to draw.
   * @param context - Current draw target and view mapping.
   */
  private drawImageLayer(layer: ImageLayer, context: DrawContext): void {
    const gl = this.gl;
    const sourceEntry = this.pixelSources.get(layer.pixelSourceId);
    const unitToDocument = computeUnitSquareToQuadMatrix(layer.cornerQuad);
    if (!sourceEntry || !unitToDocument) {
      return;
    }
    gl.useProgram(this.layerProgram);
    gl.bindVertexArray(this.unitSquareVertexArray);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4fv(this.layerUniforms.documentToClip, context.documentToClip);
    gl.uniform1i(this.layerUniforms.sourceTexture, 0);
    gl.activeTexture(gl.TEXTURE0);
    const crop = layer.sourceCrop;
    gl.bindTexture(gl.TEXTURE_2D, sourceEntry.texture);
    gl.uniformMatrix3fv(this.layerUniforms.unitToDocument, true, toFloat32Matrix(unitToDocument));
    gl.uniform4f(this.layerUniforms.sourceCrop, crop.x, crop.y, crop.width, crop.height);
    gl.uniform1f(this.layerUniforms.opacity, layer.opacity);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Draws the transparency checkerboard over the document bounds.
   */
  private drawCheckerboard(document: ImageDocument, documentToClip: DocumentToClip, squareSizePx: number): void {
    const gl = this.gl;
    const documentQuad = createQuadFromRect({ x: 0, y: 0, width: document.widthPx, height: document.heightPx });
    const unitToDocument = computeUnitSquareToQuadMatrix(documentQuad);
    if (!unitToDocument) {
      return;
    }
    gl.useProgram(this.checkerboardProgram);
    gl.bindVertexArray(this.unitSquareVertexArray);
    gl.disable(gl.BLEND);
    gl.uniformMatrix3fv(this.checkerboardUniforms.unitToDocument, true, toFloat32Matrix(unitToDocument));
    gl.uniform4fv(this.checkerboardUniforms.documentToClip, documentToClip);
    gl.uniform1f(this.checkerboardUniforms.squareSizePx, squareSizePx);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  /**
   * Allocates an immutable RGBA8 texture configured for texelFetch sampling
   * and for uploading straight (un-premultiplied) data without colour changes.
   * @returns The bound texture, ready for texSubImage2D.
   */
  private allocateSourceTexture(width: number, height: number): WebGLTexture {
    const gl = this.gl;
    if (width > this.maxTextureSize || height > this.maxTextureSize) {
      throw new Error(`Image ${width}x${height} exceeds the GPU limit of ${this.maxTextureSize}px.`);
    }
    const texture = gl.createTexture();
    if (!texture) {
      throw new Error("Could not allocate a GPU texture (out of video memory?).");
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    return texture;
  }

  /** @returns The colour format used for export tiles (and their group targets). */
  private getExportTargetFormat(): number {
    const gl = this.gl;
    return this.exportPrecision === "float32" ? gl.RGBA32F : this.exportPrecision === "float16" ? gl.RGBA16F : gl.RGBA8;
  }

  /**
   * Creates an off-screen colour target.
   * @param width - Width in pixels.
   * @param height - Height in pixels.
   * @param internalFormat - Texture format (RGBA8 or a float format).
   * @returns Framebuffer, texture and their description.
   */
  private createRenderTarget(width: number, height: number, internalFormat: number): RenderTarget {
    const gl = this.gl;
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) {
      throw new Error("Could not allocate an off-screen render target.");
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error(`Off-screen render target is incomplete (status 0x${status.toString(16)}).`);
    }
    return { framebuffer, texture, width, height, internalFormat };
  }

  /**
   * Uploads the four unit-square corners as a triangle strip.
   * @returns Vertex array bound to the shared aUnitCorner attribute.
   */
  private createUnitSquareGeometry(): WebGLVertexArrayObject {
    const gl = this.gl;
    const vertexArray = gl.createVertexArray();
    const vertexBuffer = gl.createBuffer();
    if (!vertexArray || !vertexBuffer) {
      throw new Error("Could not allocate vertex buffers.");
    }
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    // Strip order: top-left, top-right, bottom-left, bottom-right.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    // Both programs share the vertex shader; bind attribute 0 explicitly for each.
    for (const program of [this.layerProgram, this.checkerboardProgram]) {
      const location = gl.getAttribLocation(program, "aUnitCorner");
      if (location !== 0) {
        throw new Error("aUnitCorner must be bound to attribute location 0.");
      }
    }
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vertexArray;
  }
}

/**
 * Picks the most precise export render target the GPU supports.
 * Float32 blending needs EXT_float_blend; float16 blending only needs
 * EXT_color_buffer_float. Bytes are the lossy last resort.
 * @param gl - WebGL2 context.
 * @returns The chosen precision.
 */
function detectExportPrecision(gl: WebGL2RenderingContext): ExportPrecision {
  const canRenderFloat = gl.getExtension("EXT_color_buffer_float") !== null;
  if (!canRenderFloat) {
    return "byte";
  }
  return gl.getExtension("EXT_float_blend") !== null ? "float32" : "float16";
}

/**
 * Compiles and links a program, binding aUnitCorner to location 0.
 * @throws With the driver's log when compilation or linking fails.
 */
function linkProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) {
    throw new Error("Could not create a shader program.");
  }
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.bindAttribLocation(program, 0, "aUnitCorner");
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`);
  }
  return program;
}

/**
 * Compiles one shader stage.
 * @throws With the driver's log when compilation fails.
 */
function compileShader(gl: WebGL2RenderingContext, shaderType: number, source: string): WebGLShader {
  const shader = gl.createShader(shaderType);
  if (!shader) {
    throw new Error("Could not create a shader.");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown error";
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

/**
 * Looks up a uniform that must exist (unused uniforms are stripped by drivers,
 * so a missing one indicates a shader/code mismatch).
 */
function requireUniform(gl: WebGL2RenderingContext, program: WebGLProgram, uniformName: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, uniformName);
  if (location === null) {
    throw new Error(`Uniform ${uniformName} not found in shader program.`);
  }
  return location;
}

/** @returns The matrix as a Float32Array for uniform upload. */
function toFloat32Matrix(matrix: Matrix3): Float32Array {
  return new Float32Array(matrix);
}
