/**
 * Recent colours and named colour palettes, shared by every colour picker in
 * the app and kept in localStorage between sessions.
 *
 * The state is immutable: every operation below is a pure function that
 * returns a new state (or the same state when the change is not allowed, for
 * example past a limit). ColorLibrary holds the current state, saves it and
 * tells listeners. Stored data is validated on load, so a corrupt entry can
 * never stop the app starting: bad parts fall back to the defaults.
 *
 * Colours are kept as upper-case "#RRGGBB" so two spellings of one colour
 * always compare equal.
 */

/** One swatch of a palette. */
export interface PaletteColor {
  /** "#RRGGBB", upper case. */
  readonly hex: string;
  /** Optional display name, shown in the tooltip (the default palette has names). */
  readonly name?: string;
}

/** A named list of swatches. */
export interface ColorPalette {
  readonly id: string;
  readonly name: string;
  readonly colors: readonly PaletteColor[];
}

/** Everything the colour library stores. */
export interface ColorLibraryState {
  /** Most recently used first, unique, at most MAX_RECENT_COLORS. */
  readonly recentColors: readonly string[];
  /** At most MAX_PALETTES; the default palette is always present. */
  readonly palettes: readonly ColorPalette[];
  /** Palette shown in the popover. */
  readonly selectedPaletteId: string;
}

export const MAX_RECENT_COLORS = 10;
export const MAX_PALETTES = 10;
export const MAX_PALETTE_COLORS = 20;
export const MIN_PALETTE_COLORS = 1;
export const MAX_PALETTE_NAME_LENGTH = 40;
export const DEFAULT_PALETTE_ID = "default";
/** Shown in the Recent row while no colour has been used yet. */
export const EMPTY_RECENT_PLACEHOLDERS: readonly string[] = ["#FFFFFF", "#000000"];

const DEFAULT_PALETTE_NAME = "Default";
const DEFAULT_PALETTE_COLORS: readonly PaletteColor[] = [
  { hex: "#FF0000", name: "Red" },
  { hex: "#00FF00", name: "Green" },
  { hex: "#0000FF", name: "Blue" },
  { hex: "#FFFF00", name: "Yellow" },
  { hex: "#00FFFF", name: "Cyan (Aqua)" },
  { hex: "#FF00FF", name: "Magenta (Fuchsia)" },
  { hex: "#FFA500", name: "Orange" },
  { hex: "#800080", name: "Purple" },
  { hex: "#FFFFFF", name: "White" },
  { hex: "#000000", name: "Black" },
];
const COLOR_LIBRARY_STORAGE_KEY = "photoeditorlite.colors";

/**
 * Reads a typed colour in any common spelling.
 * @param value - "#RRGGBB", "RRGGBB", "#RGB" or "RGB", any case, spaces ignored.
 * @returns "#RRGGBB" in upper case, or null when the text is not a colour.
 */
export function normalizeHexColor(value: string): string | null {
  const digits = value.trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(digits)) {
    return `#${digits.toUpperCase()}`;
  }
  if (/^[0-9a-f]{3}$/i.test(digits)) {
    const expanded = [...digits].map((digit) => digit + digit).join("");
    return `#${expanded.toUpperCase()}`;
  }
  return null;
}

/** @returns A fresh copy of the built-in default palette. */
export function createDefaultPalette(): ColorPalette {
  return { id: DEFAULT_PALETTE_ID, name: DEFAULT_PALETTE_NAME, colors: DEFAULT_PALETTE_COLORS };
}

/** @returns The state of a first run: no recent colours, only the default palette. */
export function createDefaultLibraryState(): ColorLibraryState {
  return { recentColors: [], palettes: [createDefaultPalette()], selectedPaletteId: DEFAULT_PALETTE_ID };
}

/**
 * Records a used colour. A colour already in the list moves to the front
 * instead of appearing twice; the oldest colour drops off past the limit.
 * @param state - Current state.
 * @param color - Colour in any spelling normalizeHexColor accepts; invalid text is ignored.
 * @returns The new state.
 */
export function addRecentColor(state: ColorLibraryState, color: string): ColorLibraryState {
  const normalized = normalizeHexColor(color);
  if (!normalized) {
    return state;
  }
  if (state.recentColors[0] === normalized) {
    return state;
  }
  const withoutColor = state.recentColors.filter((recentColor) => recentColor !== normalized);
  return { ...state, recentColors: [normalized, ...withoutColor].slice(0, MAX_RECENT_COLORS) };
}

/**
 * @param state - Current state.
 * @returns The selected palette (falls back to the default if the id is stale).
 */
export function getSelectedPalette(state: ColorLibraryState): ColorPalette {
  return state.palettes.find((palette) => palette.id === state.selectedPaletteId) ?? state.palettes[0] ?? createDefaultPalette();
}

/**
 * @param state - Current state.
 * @param paletteId - Palette to show.
 * @returns The new state; unknown ids are ignored.
 */
export function selectPalette(state: ColorLibraryState, paletteId: string): ColorLibraryState {
  return state.palettes.some((palette) => palette.id === paletteId) ? { ...state, selectedPaletteId: paletteId } : state;
}

/** @returns True while another palette can be added. */
export function canAddPalette(state: ColorLibraryState): boolean {
  return state.palettes.length < MAX_PALETTES;
}

/**
 * Suggests a name like "Palette 2" that no palette uses yet.
 * @param state - Current state.
 * @returns The name.
 */
export function createNextPaletteName(state: ColorLibraryState): string {
  const usedNames = new Set(state.palettes.map((palette) => palette.name));
  let paletteNumber = state.palettes.length + 1;
  while (usedNames.has(`Palette ${paletteNumber}`)) {
    paletteNumber += 1;
  }
  return `Palette ${paletteNumber}`;
}

/**
 * Adds a palette and selects it.
 * @param state - Current state.
 * @param name - Display name (trimmed; an empty name gets the next "Palette N").
 * @param colors - Starting swatches; only the first MAX_PALETTE_COLORS valid ones are kept.
 * @returns The new state, or the same state at the palette limit or with no valid colour.
 */
export function addPalette(state: ColorLibraryState, name: string, colors: readonly PaletteColor[]): ColorLibraryState {
  const validColors = sanitizePaletteColors(colors);
  if (!canAddPalette(state) || validColors.length < MIN_PALETTE_COLORS) {
    return state;
  }
  const palette: ColorPalette = { id: createNextPaletteId(state), name: cleanPaletteName(name) || createNextPaletteName(state), colors: validColors };
  return { ...state, palettes: [...state.palettes, palette], selectedPaletteId: palette.id };
}

/**
 * @param state - Current state.
 * @param paletteId - Palette to rename.
 * @param name - New name; blank names are ignored.
 * @returns The new state.
 */
export function renamePalette(state: ColorLibraryState, paletteId: string, name: string): ColorLibraryState {
  const cleanedName = cleanPaletteName(name);
  if (!cleanedName) {
    return state;
  }
  return updatePalette(state, paletteId, (palette) => ({ ...palette, name: cleanedName }));
}

/**
 * Deletes a palette. The default palette cannot be deleted. The default
 * palette is selected afterwards if the deleted one was selected.
 * @param state - Current state.
 * @param paletteId - Palette to delete.
 * @returns The new state.
 */
export function deletePalette(state: ColorLibraryState, paletteId: string): ColorLibraryState {
  if (paletteId === DEFAULT_PALETTE_ID || !state.palettes.some((palette) => palette.id === paletteId)) {
    return state;
  }
  const palettes = state.palettes.filter((palette) => palette.id !== paletteId);
  const selectedPaletteId = state.selectedPaletteId === paletteId ? DEFAULT_PALETTE_ID : state.selectedPaletteId;
  return { ...state, palettes, selectedPaletteId };
}

/**
 * Puts the default palette's name and colours back.
 * @param state - Current state.
 * @returns The new state.
 */
export function resetDefaultPalette(state: ColorLibraryState): ColorLibraryState {
  return updatePalette(state, DEFAULT_PALETTE_ID, () => createDefaultPalette());
}

/**
 * Appends a swatch.
 * @param state - Current state.
 * @param paletteId - Palette to change.
 * @param color - Colour to add; invalid text is ignored.
 * @returns The new state, or the same state when the palette is full.
 */
export function addColorToPalette(state: ColorLibraryState, paletteId: string, color: string): ColorLibraryState {
  const normalized = normalizeHexColor(color);
  if (!normalized) {
    return state;
  }
  return updatePalette(state, paletteId, (palette) =>
    palette.colors.length >= MAX_PALETTE_COLORS ? palette : { ...palette, colors: [...palette.colors, { hex: normalized }] },
  );
}

/**
 * Removes a swatch, keeping at least MIN_PALETTE_COLORS.
 * @param state - Current state.
 * @param paletteId - Palette to change.
 * @param colorIndex - Position of the swatch.
 * @returns The new state.
 */
export function removeColorFromPalette(state: ColorLibraryState, paletteId: string, colorIndex: number): ColorLibraryState {
  return updatePalette(state, paletteId, (palette) => {
    if (palette.colors.length <= MIN_PALETTE_COLORS || !isValidIndex(palette.colors, colorIndex)) {
      return palette;
    }
    return { ...palette, colors: palette.colors.filter((_color, index) => index !== colorIndex) };
  });
}

/**
 * Replaces a swatch's colour (its name is dropped: it no longer describes the colour).
 * @param state - Current state.
 * @param paletteId - Palette to change.
 * @param colorIndex - Position of the swatch.
 * @param color - New colour; invalid text is ignored.
 * @returns The new state.
 */
export function replaceColorInPalette(state: ColorLibraryState, paletteId: string, colorIndex: number, color: string): ColorLibraryState {
  const normalized = normalizeHexColor(color);
  if (!normalized) {
    return state;
  }
  return updatePalette(state, paletteId, (palette) => {
    if (!isValidIndex(palette.colors, colorIndex)) {
      return palette;
    }
    return { ...palette, colors: palette.colors.map((swatch, index) => (index === colorIndex ? { hex: normalized } : swatch)) };
  });
}

/**
 * Moves a swatch to another position (drag to reorder).
 * @param state - Current state.
 * @param paletteId - Palette to change.
 * @param fromIndex - Current position of the swatch.
 * @param toIndex - Position it should end up at.
 * @returns The new state.
 */
export function movePaletteColor(state: ColorLibraryState, paletteId: string, fromIndex: number, toIndex: number): ColorLibraryState {
  return updatePalette(state, paletteId, (palette) => {
    if (fromIndex === toIndex || !isValidIndex(palette.colors, fromIndex) || !isValidIndex(palette.colors, toIndex)) {
      return palette;
    }
    const reordered = [...palette.colors];
    const [movedSwatch] = reordered.splice(fromIndex, 1);
    reordered.splice(toIndex, 0, movedSwatch!);
    return { ...palette, colors: reordered };
  });
}

/**
 * Validates stored data, keeping every part that is well formed.
 * @param stored - Parsed JSON (or anything else).
 * @returns A valid state; the default palette is always present and first.
 */
export function parseStoredLibrary(stored: unknown): ColorLibraryState {
  const defaults = createDefaultLibraryState();
  if (typeof stored !== "object" || stored === null) {
    return defaults;
  }
  const record = stored as Record<string, unknown>;
  const recentColors = parseRecentColors(record.recentColors);
  const storedPalettes = Array.isArray(record.palettes) ? record.palettes.map(parseStoredPalette).filter(isPresent) : [];
  const uniquePalettes = storedPalettes.filter((palette, index) => storedPalettes.findIndex((other) => other.id === palette.id) === index);
  const defaultPalette = uniquePalettes.find((palette) => palette.id === DEFAULT_PALETTE_ID) ?? createDefaultPalette();
  const otherPalettes = uniquePalettes.filter((palette) => palette.id !== DEFAULT_PALETTE_ID).slice(0, MAX_PALETTES - 1);
  const parsedState: ColorLibraryState = { recentColors, palettes: [defaultPalette, ...otherPalettes], selectedPaletteId: DEFAULT_PALETTE_ID };
  return typeof record.selectedPaletteId === "string" ? selectPalette(parsedState, record.selectedPaletteId) : parsedState;
}

/**
 * Holds the library state, saves every change to localStorage and tells
 * listeners (the popover re-renders from them).
 */
export class ColorLibrary {
  private state: ColorLibraryState;
  private readonly listeners = new Set<(state: ColorLibraryState) => void>();

  constructor(private readonly storage: Storage | null = readWindowStorage()) {
    this.state = this.load();
  }

  /** @returns The current state. */
  getState(): ColorLibraryState {
    return this.state;
  }

  /**
   * Applies one of the operations above, then saves and notifies if anything changed.
   * @param operation - Pure state transform.
   */
  update(operation: (state: ColorLibraryState) => ColorLibraryState): void {
    const nextState = operation(this.state);
    if (nextState === this.state) {
      return;
    }
    this.state = nextState;
    this.save();
    for (const listener of this.listeners) {
      listener(nextState);
    }
  }

  /**
   * @param listener - Called after every change.
   * @returns A function that removes the listener.
   */
  subscribe(listener: (state: ColorLibraryState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reads the saved state; storage errors and bad data give the defaults. */
  private load(): ColorLibraryState {
    try {
      return parseStoredLibrary(JSON.parse(this.storage?.getItem(COLOR_LIBRARY_STORAGE_KEY) ?? "null"));
    } catch {
      return createDefaultLibraryState();
    }
  }

  /** Saves the state; a full or disabled storage keeps the change for this session only. */
  private save(): void {
    try {
      this.storage?.setItem(COLOR_LIBRARY_STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Storage can be full or disabled; the change still applies for this session.
    }
  }
}

/** @returns window.localStorage, or null where it is unavailable (tests, locked-down webviews). */
function readWindowStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Applies a change to one palette, returning the same state if the palette or its contents did not change. */
function updatePalette(state: ColorLibraryState, paletteId: string, change: (palette: ColorPalette) => ColorPalette): ColorLibraryState {
  let changed = false;
  const palettes = state.palettes.map((palette) => {
    if (palette.id !== paletteId) {
      return palette;
    }
    const updatedPalette = change(palette);
    changed = updatedPalette !== palette;
    return updatedPalette;
  });
  return changed ? { ...state, palettes } : state;
}

/** @returns An id like "palette-3" not used by any palette. */
function createNextPaletteId(state: ColorLibraryState): string {
  const usedIds = new Set(state.palettes.map((palette) => palette.id));
  let paletteNumber = 1;
  while (usedIds.has(`palette-${paletteNumber}`)) {
    paletteNumber += 1;
  }
  return `palette-${paletteNumber}`;
}

/** Trims a palette name and limits its length. */
function cleanPaletteName(name: string): string {
  return name.trim().slice(0, MAX_PALETTE_NAME_LENGTH);
}

/** Keeps valid, normalised swatches, up to the per-palette limit. */
function sanitizePaletteColors(colors: readonly PaletteColor[]): PaletteColor[] {
  return colors
    .map((swatch) => {
      const hex = normalizeHexColor(swatch.hex);
      if (!hex) {
        return null;
      }
      return swatch.name ? { hex, name: swatch.name } : { hex };
    })
    .filter(isPresent)
    .slice(0, MAX_PALETTE_COLORS);
}

/** Reads stored recent colours: valid, unique, newest first, at most the limit. */
function parseRecentColors(stored: unknown): string[] {
  if (!Array.isArray(stored)) {
    return [];
  }
  const normalized = stored.map((value) => (typeof value === "string" ? normalizeHexColor(value) : null)).filter(isPresent);
  return [...new Set(normalized)].slice(0, MAX_RECENT_COLORS);
}

/** Reads one stored palette, or null if it is unusable. */
function parseStoredPalette(stored: unknown): ColorPalette | null {
  if (typeof stored !== "object" || stored === null) {
    return null;
  }
  const record = stored as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id === "" || typeof record.name !== "string" || !Array.isArray(record.colors)) {
    return null;
  }
  const storedSwatches = record.colors
    .filter((swatch): swatch is Record<string, unknown> => typeof swatch === "object" && swatch !== null && typeof (swatch as Record<string, unknown>).hex === "string")
    .map((swatch) => (typeof swatch.name === "string" ? { hex: swatch.hex as string, name: swatch.name } : { hex: swatch.hex as string }));
  const colors = sanitizePaletteColors(storedSwatches);
  const name = cleanPaletteName(record.name);
  if (colors.length < MIN_PALETTE_COLORS || !name) {
    return null;
  }
  return { id: record.id, name, colors };
}

/** @returns True when the index points at an item of the list. */
function isValidIndex(list: readonly unknown[], index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < list.length;
}

/** Type guard that drops null and undefined. */
function isPresent<ValueType>(value: ValueType | null | undefined): value is ValueType {
  return value !== null && value !== undefined;
}
