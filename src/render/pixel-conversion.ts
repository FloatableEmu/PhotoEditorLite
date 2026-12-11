/**
 * Conversions between the renderer's premultiplied float output and the
 * straight-alpha 8-bit RGBA that image files store.
 */

/**
 * Converts premultiplied float RGBA (0..1) to straight 8-bit RGBA.
 * Fully transparent pixels get RGB 0, since their colour is undefined.
 *
 * @param premultipliedPixels - Source floats, 4 per pixel.
 * @param straightPixels - Destination bytes, 4 per pixel.
 * @param destinationOffset - Byte index in the destination to start writing.
 * @param pixelCount - Number of pixels to convert.
 */
export function convertPremultipliedFloatToStraightBytes(
  premultipliedPixels: Float32Array,
  straightPixels: Uint8Array | Uint8ClampedArray,
  destinationOffset: number,
  pixelCount: number,
): void {
  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const sourceIndex = pixelIndex * 4;
    const destinationIndex = destinationOffset + sourceIndex;
    const alpha = clampUnit(premultipliedPixels[sourceIndex + 3]!);
    const alphaByte = Math.round(alpha * 255);
    if (alphaByte === 0) {
      straightPixels[destinationIndex] = 0;
      straightPixels[destinationIndex + 1] = 0;
      straightPixels[destinationIndex + 2] = 0;
      straightPixels[destinationIndex + 3] = 0;
      continue;
    }
    for (let channel = 0; channel < 3; channel += 1) {
      const straightValue = clampUnit(premultipliedPixels[sourceIndex + channel]! / alpha);
      straightPixels[destinationIndex + channel] = Math.round(straightValue * 255);
    }
    straightPixels[destinationIndex + 3] = alphaByte;
  }
}

/**
 * Converts premultiplied 8-bit RGBA to straight 8-bit RGBA in place.
 * Used only on the fallback path when float render targets are unavailable;
 * colour precision is reduced for low-alpha pixels.
 * @param pixels - Bytes to convert, 4 per pixel.
 */
export function unpremultiplyBytesInPlace(pixels: Uint8Array): void {
  for (let index = 0; index < pixels.length; index += 4) {
    const alphaByte = pixels[index + 3]!;
    if (alphaByte === 0) {
      pixels[index] = 0;
      pixels[index + 1] = 0;
      pixels[index + 2] = 0;
      continue;
    }
    for (let channel = 0; channel < 3; channel += 1) {
      pixels[index + channel] = Math.min(255, Math.round((pixels[index + channel]! * 255) / alphaByte));
    }
  }
}

/**
 * Clamps a number to the 0..1 range.
 * @param value - Number to clamp.
 * @returns Clamped value.
 */
function clampUnit(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
