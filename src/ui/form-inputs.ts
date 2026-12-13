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
