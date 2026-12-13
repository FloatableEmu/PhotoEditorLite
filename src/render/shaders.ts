/**
 * GLSL sources for the WebGL2 renderer.
 *
 * Layer vertex shader: positions the four corners of the unit square through
 * the layer homography. The homogeneous w from the homography is passed as the
 * clip-space w, so the GPU's perspective-correct interpolation of `vUnitCoord`
 * gives exact projective texture mapping (needed for Distort). For affine
 * placements w is 1 and this reduces to ordinary 2D rendering.
 */

export const LAYER_VERTEX_SHADER = `#version 300 es
in vec2 aUnitCorner;
// Unit square -> document pixels (projective).
uniform mat3 uUnitToDocument;
// Document pixels -> clip space (affine): clip = doc * xy + zw.
uniform vec4 uDocumentToClip;
out vec2 vUnitCoord;

void main() {
  vec3 documentHomogeneous = uUnitToDocument * vec3(aUnitCorner, 1.0);
  vUnitCoord = aUnitCorner;
  // Apply the affine view to (x*w, y*w, w) so w survives for the divide.
  vec2 clipTimesW = documentHomogeneous.xy * uDocumentToClip.xy + uDocumentToClip.zw * documentHomogeneous.z;
  gl_Position = vec4(clipTimesW, 0.0, documentHomogeneous.z);
}
`;

/**
 * Layer fragment shader. Textures hold straight (un-premultiplied) 8-bit
 * RGBA so imported PNG colour survives exactly. Filtering straight alpha
 * with GL_LINEAR bleeds the colour of fully transparent pixels into edges, so
 * bilinear filtering is done by hand on premultiplied samples instead.
 * Output is premultiplied for blending with ONE, ONE_MINUS_SRC_ALPHA.
 */
export const LAYER_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUnitCoord;
uniform highp sampler2D uSourceTexture;
// Crop rectangle in source texels: x, y, width, height.
uniform vec4 uSourceCrop;
uniform float uOpacity;
out vec4 outColor;

vec4 fetchPremultiplied(ivec2 texel, ivec2 minTexel, ivec2 maxTexel) {
  vec4 straightColor = texelFetch(uSourceTexture, clamp(texel, minTexel, maxTexel), 0);
  return vec4(straightColor.rgb * straightColor.a, straightColor.a);
}

void main() {
  // Texel-centre space: integer values sit exactly on texel centres.
  vec2 texelPosition = uSourceCrop.xy + vUnitCoord * uSourceCrop.zw - 0.5;
  // Snap near-integer positions so 1:1 placement samples a single texel and
  // round-trips bit-exactly instead of picking up a 0.001% neighbour weight.
  vec2 roundedPosition = floor(texelPosition + 0.5);
  texelPosition = mix(texelPosition, roundedPosition, vec2(lessThan(abs(texelPosition - roundedPosition), vec2(1e-3))));

  vec2 baseTexelFloat = floor(texelPosition);
  vec2 blendWeight = texelPosition - baseTexelFloat;
  ivec2 baseTexel = ivec2(baseTexelFloat);
  ivec2 minTexel = ivec2(uSourceCrop.xy);
  ivec2 maxTexel = ivec2(uSourceCrop.xy + uSourceCrop.zw) - 1;

  vec4 topRow = mix(
    fetchPremultiplied(baseTexel, minTexel, maxTexel),
    fetchPremultiplied(baseTexel + ivec2(1, 0), minTexel, maxTexel),
    blendWeight.x);
  vec4 bottomRow = mix(
    fetchPremultiplied(baseTexel + ivec2(0, 1), minTexel, maxTexel),
    fetchPremultiplied(baseTexel + ivec2(1, 1), minTexel, maxTexel),
    blendWeight.x);
  outColor = mix(topRow, bottomRow, blendWeight.y) * uOpacity;
}
`;

/**
 * Checkerboard drawn under the document bounds so transparency is visible.
 * Squares are fixed in screen pixels, matching common editor behaviour.
 */
export const CHECKERBOARD_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float uSquareSizePx;
out vec4 outColor;

void main() {
  vec2 cell = floor(gl_FragCoord.xy / uSquareSizePx);
  float isLightSquare = mod(cell.x + cell.y, 2.0);
  vec3 color = mix(vec3(0.78), vec3(0.98), isLightSquare);
  outColor = vec4(color, 1.0);
}
`;

/**
 * Colour layer: a solid colour over its quad (the whole canvas). Output is
 * premultiplied like every other layer.
 */
export const SOLID_COLOR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
// Straight RGBA, 0..1.
uniform vec4 uColor;
uniform float uOpacity;
out vec4 outColor;

void main() {
  outColor = vec4(uColor.rgb * uColor.a, uColor.a) * uOpacity;
}
`;

/**
 * Group composite: draws a group's off-screen render (already premultiplied)
 * over the whole render target, scaled by the group's opacity. The group
 * target has the same size as the current target, so texel = fragment.
 */
export const GROUP_COMPOSITE_VERTEX_SHADER = `#version 300 es
in vec2 aUnitCorner;

void main() {
  gl_Position = vec4(aUnitCorner * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const GROUP_COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform highp sampler2D uGroupTexture;
uniform float uOpacity;
out vec4 outColor;

void main() {
  outColor = texelFetch(uGroupTexture, ivec2(gl_FragCoord.xy), 0) * uOpacity;
}
`;

/**
 * Selection overlay: marching ants along the edge of the selection (where
 * coverage crosses 50%), and a faint blue tint over pixels that are only
 * weakly selected (below 50%), so feathered selections are visible.
 *
 * Drawn over a box slightly larger than the mask so the outer edge is found;
 * mask reads outside the texture count as unselected. Neighbours are one
 * screen pixel away (dFdx/dFdy), so the line stays one pixel wide at any zoom.
 * Output is premultiplied.
 */
export const SELECTION_OVERLAY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUnitCoord;
uniform highp sampler2D uMaskTexture;
// The drawn box in mask texels: x, y, width, height (may reach past the mask).
uniform vec4 uMaskBox;
uniform vec2 uMaskSize;
// Advances over time to make the ants march.
uniform float uDashPhase;
out vec4 outColor;

float readMask(vec2 texelPosition) {
  ivec2 texel = ivec2(floor(texelPosition));
  if (any(lessThan(texel, ivec2(0))) || any(greaterThanEqual(texel, ivec2(uMaskSize)))) {
    return 0.0;
  }
  return texelFetch(uMaskTexture, texel, 0).r;
}

void main() {
  vec2 texelPosition = uMaskBox.xy + vUnitCoord * uMaskBox.zw;
  vec2 screenStepX = dFdx(texelPosition);
  vec2 screenStepY = dFdy(texelPosition);
  float coverage = readMask(texelPosition);
  bool isInside = coverage >= 0.5;
  bool touchesOutside =
    readMask(texelPosition + screenStepX) < 0.5 || readMask(texelPosition - screenStepX) < 0.5 ||
    readMask(texelPosition + screenStepY) < 0.5 || readMask(texelPosition - screenStepY) < 0.5;
  if (isInside && touchesOutside) {
    float dash = mod(floor((gl_FragCoord.x + gl_FragCoord.y) / 4.0 + uDashPhase), 2.0);
    outColor = vec4(vec3(dash), 1.0);
    return;
  }
  if (coverage > 0.0 && !isInside) {
    outColor = vec4(0.1, 0.45, 0.95, 1.0) * 0.25;
    return;
  }
  discard;
}
`;
