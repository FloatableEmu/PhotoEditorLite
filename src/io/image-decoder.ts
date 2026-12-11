/**
 * Decodes image files into GPU-ready bitmaps while preserving straight alpha.
 */

/** Result of decoding one file. */
export interface DecodedImage {
  readonly bitmap: ImageBitmap;
  readonly originalWidth: number;
  readonly originalHeight: number;
  /** True when the image exceeded the GPU texture limit and was scaled down. */
  readonly wasDownscaled: boolean;
}

/** File types the importer accepts. PNG is the primary, alpha-preserving format. */
export const IMPORTABLE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "svg"] as const;

/** Default size of the longest side when an SVG is rasterized into a layer. */
export const DEFAULT_VECTOR_LONGEST_SIDE_PX = 1024;

/** Options that only matter for some formats. */
export interface DecodeOptions {
  /** Longest side, in pixels, that an SVG is rendered at. */
  readonly vectorLongestSidePx?: number;
}

const MIME_TYPE_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
};

/**
 * Decodes encoded image bytes.
 *
 * premultiplyAlpha "none" and colorSpaceConversion "none" ask the browser
 * engine to hand over the file's exact straight RGBA values, which is what
 * keeps PNG transparency lossless through import and export.
 *
 * @param fileBytes - Encoded file contents.
 * @param fileName - Used to pick the MIME type.
 * @param maxTextureSize - GPU limit; larger images are downscaled to fit.
 * @param options - Format-specific options (SVG render size).
 * @returns The decoded bitmap. The caller owns it and must close() it.
 */
export async function decodeImageBytes(
  fileBytes: Uint8Array,
  fileName: string,
  maxTextureSize: number,
  options: DecodeOptions = {},
): Promise<DecodedImage> {
  const extension = getFileExtension(fileName);
  const mimeType = MIME_TYPE_BY_EXTENSION[extension];
  if (!mimeType) {
    throw new Error(`Unsupported file type ".${extension}". Supported: ${IMPORTABLE_EXTENSIONS.join(", ")}.`);
  }
  if (extension === "svg") {
    const requestedLongestSide = options.vectorLongestSidePx ?? DEFAULT_VECTOR_LONGEST_SIDE_PX;
    return rasterizeSvg(fileBytes, Math.min(requestedLongestSide, maxTextureSize), requestedLongestSide > maxTextureSize);
  }
  const imageBlob = new Blob([fileBytes as BlobPart], { type: mimeType });
  const exactOptions: ImageBitmapOptions = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
  const bitmap = await createImageBitmap(imageBlob, exactOptions);
  const originalWidth = bitmap.width;
  const originalHeight = bitmap.height;

  const scale = Math.min(1, maxTextureSize / originalWidth, maxTextureSize / originalHeight);
  if (scale >= 1) {
    return { bitmap, originalWidth, originalHeight, wasDownscaled: false };
  }
  bitmap.close();
  const resizedBitmap = await createImageBitmap(imageBlob, {
    ...exactOptions,
    resizeWidth: Math.floor(originalWidth * scale),
    resizeHeight: Math.floor(originalHeight * scale),
    resizeQuality: "high",
  });
  return { bitmap: resizedBitmap, originalWidth, originalHeight, wasDownscaled: true };
}

/**
 * @param fileName - File name or path.
 * @returns Lower-case extension without the dot, or "" if none.
 */
export function getFileExtension(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop() ?? fileName;
  const dotIndex = baseName.lastIndexOf(".");
  return dotIndex < 0 ? "" : baseName.slice(dotIndex + 1).toLowerCase();
}

/**
 * @param fileName - File name or path.
 * @returns The base name without directory or extension, for layer names.
 */
export function getFileStem(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop() ?? fileName;
  const dotIndex = baseName.lastIndexOf(".");
  return dotIndex <= 0 ? baseName : baseName.slice(0, dotIndex);
}

/**
 * Renders SVG markup to a bitmap at a chosen size.
 *
 * The SVG is drawn through an <img>, which is the browser engine's sandboxed
 * mode: scripts never run and external resources are never fetched, so an
 * untrusted SVG file is safe to import. The root element's width and height
 * are rewritten to the target size first so the vector is rendered crisply
 * at that size instead of being rendered small and scaled up.
 *
 * Note: this goes through a 2D canvas, so the colour of semi-transparent
 * anti-aliased edges can round slightly. Opaque areas are exact.
 *
 * @param svgBytes - SVG file contents (UTF-8).
 * @param longestSidePx - Size of the longer side of the result.
 * @param wasClamped - Whether the requested size was reduced to the GPU limit.
 * @returns The rendered bitmap.
 */
async function rasterizeSvg(svgBytes: Uint8Array, longestSidePx: number, wasClamped: boolean): Promise<DecodedImage> {
  const svgDocument = new DOMParser().parseFromString(new TextDecoder().decode(svgBytes), "image/svg+xml");
  const svgRoot = svgDocument.documentElement;
  if (svgRoot.nodeName.toLowerCase() !== "svg" || svgDocument.getElementsByTagName("parsererror").length > 0) {
    throw new Error("The file is not valid SVG.");
  }
  const aspectRatio = readSvgAspectRatio(svgRoot);
  const renderWidth = Math.max(1, Math.round(aspectRatio >= 1 ? longestSidePx : longestSidePx * aspectRatio));
  const renderHeight = Math.max(1, Math.round(aspectRatio >= 1 ? longestSidePx / aspectRatio : longestSidePx));
  svgRoot.setAttribute("width", String(renderWidth));
  svgRoot.setAttribute("height", String(renderHeight));

  const sizedSvg = new Blob([new XMLSerializer().serializeToString(svgDocument)], { type: "image/svg+xml" });
  const objectUrl = URL.createObjectURL(sizedSvg);
  try {
    const svgImage = new Image();
    svgImage.src = objectUrl;
    await svgImage.decode();
    const renderCanvas = new OffscreenCanvas(renderWidth, renderHeight);
    const renderContext = renderCanvas.getContext("2d");
    if (!renderContext) {
      throw new Error("Could not create a canvas to render the SVG.");
    }
    renderContext.drawImage(svgImage, 0, 0, renderWidth, renderHeight);
    const bitmap = await createImageBitmap(renderCanvas, { premultiplyAlpha: "none" });
    return { bitmap, originalWidth: renderWidth, originalHeight: renderHeight, wasDownscaled: wasClamped };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Width / height of an SVG, from numeric width and height attributes when
 * present, otherwise from the viewBox, otherwise square.
 * @param svgRoot - The root <svg> element.
 * @returns Aspect ratio (width divided by height).
 */
export function readSvgAspectRatio(svgRoot: Element): number {
  const attributeWidth = parseSvgLength(svgRoot.getAttribute("width"));
  const attributeHeight = parseSvgLength(svgRoot.getAttribute("height"));
  if (attributeWidth && attributeHeight) {
    return attributeWidth / attributeHeight;
  }
  const viewBoxParts = (svgRoot.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const viewBoxWidth = viewBoxParts[2];
  const viewBoxHeight = viewBoxParts[3];
  if (viewBoxWidth && viewBoxHeight && viewBoxWidth > 0 && viewBoxHeight > 0) {
    return viewBoxWidth / viewBoxHeight;
  }
  return 1;
}

/**
 * Parses an absolute SVG length ("120", "120px", "90pt"). Percentages and
 * missing values return null because they say nothing about proportions.
 */
function parseSvgLength(lengthText: string | null): number | null {
  if (!lengthText || lengthText.trim().endsWith("%")) {
    return null;
  }
  const lengthValue = Number.parseFloat(lengthText);
  return Number.isFinite(lengthValue) && lengthValue > 0 ? lengthValue : null;
}
