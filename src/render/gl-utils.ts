/** Small WebGL2 helpers shared by the renderers. */
import type { Matrix3 } from "../document/geometry";

/**
 * Compiles and links a program, binding aUnitCorner to location 0.
 * @throws With the driver's log when compilation or linking fails.
 */
export function linkProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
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
export function compileShader(gl: WebGL2RenderingContext, shaderType: number, source: string): WebGLShader {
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
export function requireUniform(gl: WebGL2RenderingContext, program: WebGLProgram, uniformName: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, uniformName);
  if (location === null) {
    throw new Error(`Uniform ${uniformName} not found in shader program.`);
  }
  return location;
}

/** @returns The matrix as a Float32Array for uniform upload. */
export function toFloat32Matrix(matrix: Matrix3): Float32Array {
  return new Float32Array(matrix);
}
