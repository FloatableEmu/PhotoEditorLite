/**
 * JPG export. JPG has no transparency, so the straight-alpha composite is
 * first flattened onto a solid background colour (white by default), then
 * encoded by the browser's own JPEG encoder. Flattening happens before the
 * pixels reach a canvas, so the canvas never sees partial alpha and its
 * premultiplication cannot change any colour.
 */
import type { RgbaColor } from "../document/flood-fill";

/** Background used for JPG export unless the user picks another. */
export const DEFAULT_JPEG_BACKGROUND_HEX = "#ffffff";
/** Default JPG quality, 1..100. */
export const DEFAULT_JPEG_QUALITY = 90;

/**
 * Composites straight-alpha pixels over an opaque colour.
 * @param straightPixels - width * height * 4 bytes, straight alpha (not changed).
 * @param background - Opaque background colour (its alpha is ignored).
 * @returns New buffer, every alpha 255 (clamped bytes, ready for ImageData without a copy).
 */
export function flattenOntoBackground(straightPixels: Uint8Array, background: RgbaColor): Uint8ClampedArray<ArrayBuffer> {
  const flattened = new Uint8ClampedArray(straightPixels.length);
  for (let byteIndex = 0; byteIndex < straightPixels.length; byteIndex += 4) {
    const coverage = straightPixels[byteIndex + 3]! / 255;
    const remainder = 1 - coverage;
    flattened[byteIndex] = Math.round(straightPixels[byteIndex]! * coverage + background.red * remainder);
    flattened[byteIndex + 1] = Math.round(straightPixels[byteIndex + 1]! * coverage + background.green * remainder);
    flattened[byteIndex + 2] = Math.round(straightPixels[byteIndex + 2]! * coverage + background.blue * remainder);
    flattened[byteIndex + 3] = 255;
  }
  return flattened;
}

/**
 * Encodes opaque RGBA pixels as a baseline JPG.
 * @param width - Image width.
 * @param height - Image height.
 * @param opaquePixels - Output of flattenOntoBackground.
 * @param quality - 1..100 (higher = better quality, larger file).
 * @returns JPG file bytes.
 */
export async function encodeJpeg(width: number, height: number, opaquePixels: Uint8ClampedArray<ArrayBuffer>, quality: number): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not create a 2D canvas for JPG encoding.");
  }
  context.putImageData(new ImageData(opaquePixels, width, height), 0, 0);
  const clampedQuality = Math.min(100, Math.max(1, Math.round(quality)));
  const jpegBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: clampedQuality / 100 });
  return new Uint8Array(await jpegBlob.arrayBuffer());
}
