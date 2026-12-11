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
export const IMPORTABLE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;

const MIME_TYPE_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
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
 * @returns The decoded bitmap. The caller owns it and must close() it.
 */
export async function decodeImageBytes(fileBytes: Uint8Array, fileName: string, maxTextureSize: number): Promise<DecodedImage> {
  const extension = getFileExtension(fileName);
  const mimeType = MIME_TYPE_BY_EXTENSION[extension];
  if (!mimeType) {
    throw new Error(`Unsupported file type ".${extension}". Supported: ${IMPORTABLE_EXTENSIONS.join(", ")}.`);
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
