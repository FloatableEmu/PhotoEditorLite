/**
 * Draws the selection on top of the viewport: marching ants on its edge and
 * a faint tint over weakly selected pixels. Keeps one R8 texture of the
 * current selection mask and re-uploads it only when the selection changes.
 */
import { computeUnitSquareToQuadMatrix, createQuadFromRect } from "../document/geometry";
import type { SelectionMask } from "../document/selection-mask";
import { linkProgram, requireUniform, toFloat32Matrix } from "./gl-utils";
import { LAYER_VERTEX_SHADER, SELECTION_OVERLAY_FRAGMENT_SHADER } from "./shaders";

/** Affine document -> clip mapping packed as (scaleX, scaleY, offsetX, offsetY): clip = doc * xy + zw. */
export type DocumentToClip = readonly [number, number, number, number];

/** Screen pixels drawn past the mask on each side, so its outer edge can be outlined. */
const OUTLINE_MARGIN_SCREEN_PX = 2;

export class SelectionOverlayRenderer {
  private readonly program: WebGLProgram;
  private readonly uniforms: {
    unitToDocument: WebGLUniformLocation;
    documentToClip: WebGLUniformLocation;
    maskTexture: WebGLUniformLocation;
    maskBox: WebGLUniformLocation;
    maskSize: WebGLUniformLocation;
    dashPhase: WebGLUniformLocation;
  };
  private maskTexture: WebGLTexture | null = null;
  /** The selection currently held in maskTexture (compared by identity: masks are immutable). */
  private uploadedSelection: SelectionMask | null = null;

  /**
   * @param gl - Context shared with the main renderer.
   * @param unitSquareVertexArray - The main renderer's unit-square geometry.
   */
  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly unitSquareVertexArray: WebGLVertexArrayObject,
  ) {
    this.program = linkProgram(gl, LAYER_VERTEX_SHADER, SELECTION_OVERLAY_FRAGMENT_SHADER);
    this.uniforms = {
      unitToDocument: requireUniform(gl, this.program, "uUnitToDocument"),
      documentToClip: requireUniform(gl, this.program, "uDocumentToClip"),
      maskTexture: requireUniform(gl, this.program, "uMaskTexture"),
      maskBox: requireUniform(gl, this.program, "uMaskBox"),
      maskSize: requireUniform(gl, this.program, "uMaskSize"),
      dashPhase: requireUniform(gl, this.program, "uDashPhase"),
    };
  }

  /**
   * Draws the selection outline into the bound framebuffer.
   * @param selection - Selection to show; null frees the mask texture and draws nothing.
   * @param documentToClip - Current view mapping.
   * @param zoomDevice - Device pixels per document pixel.
   * @param dashPhase - Animation step for the marching ants.
   */
  draw(selection: SelectionMask | null, documentToClip: DocumentToClip, zoomDevice: number, dashPhase: number): void {
    if (!selection) {
      this.releaseMaskTexture();
      return;
    }
    const gl = this.gl;
    const texture = this.ensureMaskTexture(selection);
    const marginPx = OUTLINE_MARGIN_SCREEN_PX / Math.max(zoomDevice, 1e-6);
    const { bounds } = selection;
    const drawnBox = { x: bounds.x - marginPx, y: bounds.y - marginPx, width: bounds.width + 2 * marginPx, height: bounds.height + 2 * marginPx };
    const unitToDocument = computeUnitSquareToQuadMatrix(createQuadFromRect(drawnBox));
    if (!unitToDocument) {
      return;
    }
    gl.useProgram(this.program);
    gl.bindVertexArray(this.unitSquareVertexArray);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(this.uniforms.maskTexture, 0);
    gl.uniformMatrix3fv(this.uniforms.unitToDocument, true, toFloat32Matrix(unitToDocument));
    gl.uniform4fv(this.uniforms.documentToClip, documentToClip);
    gl.uniform4f(this.uniforms.maskBox, -marginPx, -marginPx, drawnBox.width, drawnBox.height);
    gl.uniform2f(this.uniforms.maskSize, bounds.width, bounds.height);
    gl.uniform1f(this.uniforms.dashPhase, dashPhase);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  /** @returns The mask texture, uploading the selection first when it changed. */
  private ensureMaskTexture(selection: SelectionMask): WebGLTexture {
    if (this.maskTexture && this.uploadedSelection === selection) {
      return this.maskTexture;
    }
    this.releaseMaskTexture();
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) {
      throw new Error("Could not allocate the selection texture.");
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, selection.bounds.width, selection.bounds.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, selection.bounds.width, selection.bounds.height, gl.RED, gl.UNSIGNED_BYTE, selection.coverage);
    this.maskTexture = texture;
    this.uploadedSelection = selection;
    return texture;
  }

  /** Frees the mask texture (nothing selected, or a new selection replaces it). */
  private releaseMaskTexture(): void {
    if (this.maskTexture) {
      this.gl.deleteTexture(this.maskTexture);
    }
    this.maskTexture = null;
    this.uploadedSelection = null;
  }
}
