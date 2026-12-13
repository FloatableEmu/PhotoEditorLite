/**
 * Pixel edits limited by the selection: Delete (clear), Layer via Copy and
 * Layer via Cut. They work on one layer's own pixels with the selection
 * already mapped into that layer (mapSelectionToLayer), so rotated and
 * distorted layers are handled by the mapping, not here.
 *
 * Soft selections act partly: a pixel selected at 25% loses 25% of its
 * alpha when cleared, and keeps 25% of it when copied. A cut is a copy plus
 * a clear, so the two halves add back up to the original.
 *
 * Pure functions, unit tested without a GPU.
 */
import { findMaskBounds, type RgbaImage } from "./flood-fill";
import type { Rect } from "./geometry";

/** Mask value of a fully selected pixel. */
const FULLY_SELECTED = 255;

/**
 * Finds the part of a layer that the selection touches and that has
 * something to take (alpha above 0), so a copied layer is no bigger than
 * what it holds.
 * @param image - Layer pixels (straight alpha).
 * @param sourceMask - Selection mapped into the layer, one byte per pixel.
 * @param region - Part of the layer to search (its crop window).
 * @returns Smallest rectangle of selected, non-transparent pixels, or null when there are none.
 */
export function findSelectedPixelsRect(image: RgbaImage, sourceMask: Uint8Array, region: Rect): Rect | null {
  const takenMask = new Uint8Array(sourceMask.length);
  for (let pixelIndex = 0; pixelIndex < sourceMask.length; pixelIndex += 1) {
    const takenAlpha = scaleAlpha(image.pixels[pixelIndex * 4 + 3]!, sourceMask[pixelIndex]!);
    takenMask[pixelIndex] = takenAlpha > 0 ? 1 : 0;
  }
  return findMaskBounds(takenMask, image.width, region);
}

/**
 * Copies the selected part of a layer into a new, smaller image (Layer via
 * Copy). Colours are kept; alpha is scaled by the selection.
 * @param image - Layer pixels (straight alpha).
 * @param sourceMask - Selection mapped into the layer.
 * @param copyRect - Rectangle to copy, usually from findSelectedPixelsRect.
 * @returns copyRect.width * copyRect.height RGBA bytes.
 */
export function copySelectedPixels(image: RgbaImage, sourceMask: Uint8Array, copyRect: Rect): Uint8Array {
  const copiedPixels = new Uint8Array(copyRect.width * copyRect.height * 4);
  for (let rowIndex = 0; rowIndex < copyRect.height; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < copyRect.width; columnIndex += 1) {
      const sourceIndex = (copyRect.y + rowIndex) * image.width + copyRect.x + columnIndex;
      const selectedAlpha = scaleAlpha(image.pixels[sourceIndex * 4 + 3]!, sourceMask[sourceIndex]!);
      if (selectedAlpha === 0) {
        continue;
      }
      const targetByte = (rowIndex * copyRect.width + columnIndex) * 4;
      copiedPixels.set(image.pixels.subarray(sourceIndex * 4, sourceIndex * 4 + 3), targetByte);
      copiedPixels[targetByte + 3] = selectedAlpha;
    }
  }
  return copiedPixels;
}

/**
 * Removes the selected part of a layer (Delete, and the second half of
 * Layer via Cut). Alpha drops by the selection's strength; colours stay, so
 * a partly cleared pixel keeps its hue.
 * @param image - Layer pixels (not changed).
 * @param sourceMask - Selection mapped into the layer.
 * @returns New pixel buffer of the same size.
 */
export function clearSelectedPixels(image: RgbaImage, sourceMask: Uint8Array): Uint8Array {
  const clearedPixels = new Uint8Array(image.pixels);
  for (let pixelIndex = 0; pixelIndex < sourceMask.length; pixelIndex += 1) {
    const maskValue = sourceMask[pixelIndex]!;
    if (maskValue === 0) {
      continue;
    }
    const alphaByte = pixelIndex * 4 + 3;
    const originalAlpha = image.pixels[alphaByte]!;
    // Whatever a copy takes is removed, so copy + clear add back up to the original alpha.
    clearedPixels[alphaByte] = originalAlpha - scaleAlpha(originalAlpha, maskValue);
  }
  return clearedPixels;
}

/**
 * @param alpha - Pixel alpha 0..255.
 * @param maskValue - Selection strength 0..255.
 * @returns The part of the alpha that the selection takes.
 */
function scaleAlpha(alpha: number, maskValue: number): number {
  return maskValue === FULLY_SELECTED ? alpha : Math.round((alpha * maskValue) / FULLY_SELECTED);
}
