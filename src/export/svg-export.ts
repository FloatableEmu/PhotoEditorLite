/**
 * SVG export. Every visible layer becomes its own group (an Inkscape layer,
 * so it stays a separate, movable layer in Inkscape and Illustrator): image
 * layers hold one embedded PNG <image>, colour layers one canvas-sized
 * <rect>, and layer groups become nested Inkscape sub-layers with their
 * group opacity (SVG group opacity is isolated, like the app's). Layers that are only moved, resized, rotated
 * or skewed keep their original pixels and get an SVG matrix transform.
 * Perspective-distorted layers cannot be expressed by an SVG transform, so
 * the caller bakes them to pixels first and places them untransformed.
 *
 * This module only builds text; it never touches the GPU or the DOM.
 */
import type { Quad } from "../document/geometry";
import type { RgbaColor } from "../document/document-model";
import { formatHexColor } from "../document/flood-fill";

/** SVG/CSS matrix(a b c d e f): x' = a*x + c*y + e, y' = b*x + d*y + f. */
export interface AffineMatrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

/** One image layer, ready to write. */
export interface SvgLayerEntry {
  readonly kind: "image";
  readonly name: string;
  /** 0..1 */
  readonly opacity: number;
  /** PNG file bytes of the layer's pixels. */
  readonly pngBytes: Uint8Array;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  /** Maps image pixel space to document pixels. */
  readonly transform: AffineMatrix;
}

/** A colour layer: a solid rectangle covering the canvas. */
export interface SvgColorEntry {
  readonly kind: "color";
  readonly name: string;
  /** 0..1 */
  readonly opacity: number;
  readonly color: RgbaColor;
}

/** A layer group and its visible members, bottom to top. */
export interface SvgGroupEntry {
  readonly kind: "group";
  readonly name: string;
  /** 0..1 */
  readonly opacity: number;
  readonly children: readonly SvgNodeEntry[];
}

/** Anything that can appear in the exported layer tree. */
export type SvgNodeEntry = SvgLayerEntry | SvgColorEntry | SvgGroupEntry;

/** Relative tolerance for "these four corners form a parallelogram". */
const PARALLELOGRAM_TOLERANCE = 1e-6;

/**
 * Finds the matrix that maps an image of the given size onto a quad, if the
 * quad is a parallelogram (any move, resize, rotation or skew).
 * @param quad - Layer corners in document pixels (TL, TR, BR, BL).
 * @param pixelWidth - Width of the image placed on the quad.
 * @param pixelHeight - Height of the image placed on the quad.
 * @returns The matrix, or null for a perspective (non-parallelogram) quad.
 */
export function computeAffineImageTransform(quad: Quad, pixelWidth: number, pixelHeight: number): AffineMatrix | null {
  const [topLeft, topRight, bottomRight, bottomLeft] = quad;
  // A parallelogram's diagonals share a midpoint: TL + BR == TR + BL.
  const mismatchX = topLeft.x + bottomRight.x - topRight.x - bottomLeft.x;
  const mismatchY = topLeft.y + bottomRight.y - topRight.y - bottomLeft.y;
  const quadSize = Math.max(1, Math.abs(topRight.x - topLeft.x) + Math.abs(bottomLeft.y - topLeft.y) + Math.abs(topRight.y - topLeft.y) + Math.abs(bottomLeft.x - topLeft.x));
  if (Math.hypot(mismatchX, mismatchY) > PARALLELOGRAM_TOLERANCE * quadSize) {
    return null;
  }
  return {
    a: (topRight.x - topLeft.x) / pixelWidth,
    b: (topRight.y - topLeft.y) / pixelWidth,
    c: (bottomLeft.x - topLeft.x) / pixelHeight,
    d: (bottomLeft.y - topLeft.y) / pixelHeight,
    e: topLeft.x,
    f: topLeft.y,
  };
}

/**
 * Builds the SVG document.
 * @param widthPx - Canvas width (the SVG's size and viewBox).
 * @param heightPx - Canvas height.
 * @param layers - Visible top-level layers and groups, bottom to top.
 * @returns SVG file text.
 */
export function buildSvgDocument(widthPx: number, heightPx: number, layers: readonly SvgNodeEntry[]): string {
  const elementIds = { next: 1 };
  const layerElements = layers.map((layer) => buildNodeElement(layer, widthPx, heightPx, elementIds, 1));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">`,
    ...layerElements,
    "</svg>",
    "",
  ].join("\n");
}

/**
 * Writes one layer or group as an Inkscape layer group (groups recurse into sub-layers).
 * @param node - Entry to write.
 * @param widthPx - Canvas width (colour layers cover it).
 * @param heightPx - Canvas height.
 * @param elementIds - Running counter so every group gets a unique id.
 * @param depth - Nesting depth, for indentation.
 * @returns The element's text.
 */
function buildNodeElement(
  node: SvgNodeEntry,
  widthPx: number,
  heightPx: number,
  elementIds: { next: number },
  depth: number,
): string {
  const indent = "  ".repeat(depth);
  const opacityAttribute = node.opacity < 1 ? ` opacity="${formatNumber(node.opacity)}"` : "";
  const openTag = `${indent}<g id="layer-${elementIds.next}" inkscape:groupmode="layer" inkscape:label="${escapeXmlAttribute(node.name)}"${opacityAttribute}>`;
  elementIds.next += 1;
  const contentLines =
    node.kind === "group"
      ? node.children.map((child) => buildNodeElement(child, widthPx, heightPx, elementIds, depth + 1))
      : [`${indent}  ${node.kind === "image" ? buildImageElement(node) : buildColorRectElement(node.color, widthPx, heightPx)}`];
  return [openTag, ...contentLines, `${indent}</g>`].join("\n");
}

/** @returns The <image> element of an image layer, with its placement transform. */
function buildImageElement(layer: SvgLayerEntry): string {
  const { a, b, c, d, e, f } = layer.transform;
  const isPlainOffset = a === 1 && b === 0 && c === 0 && d === 1;
  const transformAttribute = isPlainOffset
    ? e === 0 && f === 0
      ? ""
      : ` transform="translate(${formatNumber(e)} ${formatNumber(f)})"`
    : ` transform="matrix(${[a, b, c, d, e, f].map(formatNumber).join(" ")})"`;
  return `<image width="${layer.pixelWidth}" height="${layer.pixelHeight}"${transformAttribute} preserveAspectRatio="none" href="data:image/png;base64,${encodeBase64(layer.pngBytes)}"/>`;
}

/** @returns A canvas-sized rectangle in the colour layer's colour. */
function buildColorRectElement(color: RgbaColor, widthPx: number, heightPx: number): string {
  const fillHex = formatHexColor(color);
  const fillOpacityAttribute = color.alpha < 255 ? ` fill-opacity="${formatNumber(color.alpha / 255)}"` : "";
  return `<rect width="${widthPx}" height="${heightPx}" fill="${fillHex}"${fillOpacityAttribute}/>`;
}

/**
 * Escapes text for use inside a double-quoted XML attribute. Layer names come
 * from file names, so they may contain any character.
 * @param text - Raw text.
 * @returns Escaped text with control characters removed.
 */
export function escapeXmlAttribute(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Writes a number compactly without exponent notation or float noise. */
function formatNumber(value: number): string {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Base64-encodes bytes in chunks, so large images do not overflow the call
 * stack (String.fromCharCode with a huge argument list).
 * @param bytes - Data to encode.
 * @returns Base64 text.
 */
export function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const binaryChunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binaryChunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(binaryChunks.join(""));
}

/**
 * Copies a rectangle out of an RGBA image (for a layer's visible crop).
 * @param pixels - Source pixels, sourceWidth * height * 4 bytes.
 * @param sourceWidth - Source image width.
 * @param region - Integer rectangle inside the image.
 * @returns region.width * region.height * 4 bytes.
 */
export function copyPixelRegion(
  pixels: Uint8Array,
  sourceWidth: number,
  region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): Uint8Array {
  const rowBytes = region.width * 4;
  const copied = new Uint8Array(rowBytes * region.height);
  for (let rowIndex = 0; rowIndex < region.height; rowIndex += 1) {
    const sourceStart = ((region.y + rowIndex) * sourceWidth + region.x) * 4;
    copied.set(pixels.subarray(sourceStart, sourceStart + rowBytes), rowIndex * rowBytes);
  }
  return copied;
}
