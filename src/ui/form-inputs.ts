/** Small helpers for reading options-bar and dialog inputs. */

/**
 * Reads a whole number from a number field, clamped to a range.
 * @param input - Field to read (may be missing).
 * @param minimum - Smallest allowed value.
 * @param maximum - Largest allowed value.
 * @param fallback - Used when the field is missing, empty or not a number.
 * @returns The value.
 */
export function readWholeNumberInput(input: HTMLInputElement | null, minimum: number, maximum: number, fallback: number): number {
  const typedValue = Math.round(Number(input?.value));
  if (!input || input.value.trim() === "" || !Number.isFinite(typedValue)) {
    return fallback;
  }
  return Math.min(maximum, Math.max(minimum, typedValue));
}

/**
 * Grows or shrinks a size field by about 10% (at least 1), as [ and ] do
 * for the brushes.
 * @param input - Size field (may be missing).
 * @param minimum - Smallest allowed value.
 * @param maximum - Largest allowed value.
 * @param fallback - Value to start from when the field holds no number.
 * @param direction - 1 grows, -1 shrinks.
 */
export function stepSizeInput(input: HTMLInputElement | null, minimum: number, maximum: number, fallback: number, direction: 1 | -1): void {
  if (!input) {
    return;
  }
  const currentSize = readWholeNumberInput(input, minimum, maximum, fallback);
  const step = Math.max(1, Math.round(currentSize * 0.1));
  input.value = String(Math.min(maximum, Math.max(minimum, currentSize + direction * step)));
}
