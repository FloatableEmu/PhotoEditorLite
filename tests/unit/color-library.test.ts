import { describe, expect, it } from "vitest";
import {
  addColorToPalette,
  addPalette,
  addRecentColor,
  ColorLibrary,
  createDefaultLibraryState,
  DEFAULT_PALETTE_ID,
  deletePalette,
  getSelectedPalette,
  MAX_PALETTE_COLORS,
  MAX_PALETTES,
  movePaletteColor,
  normalizeHexColor,
  parseStoredLibrary,
  removeColorFromPalette,
  renamePalette,
  replaceColorInPalette,
  resetDefaultPalette,
  type ColorLibraryState,
} from "../../src/ui/color-library";

/** Adds colours to the recent list in order (last one ends up first). */
function useColors(state: ColorLibraryState, colors: readonly string[]): ColorLibraryState {
  return colors.reduce(addRecentColor, state);
}

/** A palette's colours as hex strings. */
function paletteHexes(state: ColorLibraryState, paletteId: string): string[] {
  return state.palettes.find((palette) => palette.id === paletteId)!.colors.map((swatch) => swatch.hex);
}

/** Minimal in-memory Storage for ColorLibrary. */
function createMemoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
}

describe("normalizeHexColor", () => {
  it("accepts common spellings and upper-cases them", () => {
    expect(normalizeHexColor("#ffa500")).toBe("#FFA500");
    expect(normalizeHexColor(" ffa500 ")).toBe("#FFA500");
    expect(normalizeHexColor("#f0a")).toBe("#FF00AA");
  });

  it("rejects anything else", () => {
    for (const badValue of ["", "#12345", "#gggggg", "red", "#1234567"]) {
      expect(normalizeHexColor(badValue)).toBeNull();
    }
  });
});

describe("default state", () => {
  it("has the default palette in Andrew's order and no recent colours", () => {
    const state = createDefaultLibraryState();
    expect(state.recentColors).toEqual([]);
    expect(paletteHexes(state, DEFAULT_PALETTE_ID)).toEqual([
      "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#00FFFF", "#FF00FF", "#FFA500", "#800080", "#FFFFFF", "#000000",
    ]);
  });
});

describe("recent colours", () => {
  it("puts the newest colour first", () => {
    expect(useColors(createDefaultLibraryState(), ["#111111", "#222222"]).recentColors).toEqual(["#222222", "#111111"]);
  });

  it("moves a colour already in the list to the front instead of repeating it", () => {
    const state = useColors(createDefaultLibraryState(), ["#111111", "#222222", "#333333", "#222222"]);
    expect(state.recentColors).toEqual(["#222222", "#333333", "#111111"]);
  });

  it("treats different spellings of one colour as the same colour", () => {
    const state = useColors(createDefaultLibraryState(), ["#abcdef", "#ABCDEF"]);
    expect(state.recentColors).toEqual(["#ABCDEF"]);
  });

  it("keeps only the 10 newest", () => {
    const colors = Array.from({ length: 12 }, (_unused, index) => `#0000${index.toString(16).padStart(2, "0")}`);
    const state = useColors(createDefaultLibraryState(), colors);
    expect(state.recentColors).toHaveLength(10);
    expect(state.recentColors[0]).toBe("#00000B");
    expect(state.recentColors).not.toContain("#000000");
  });

  it("ignores invalid colours and returns the same state", () => {
    const state = createDefaultLibraryState();
    expect(addRecentColor(state, "nope")).toBe(state);
  });
});

describe("palettes", () => {
  it("adds and selects a new palette, up to 10", () => {
    let state = createDefaultLibraryState();
    for (let index = 1; index < MAX_PALETTES; index += 1) {
      state = addPalette(state, "", [{ hex: "#123456" }]);
    }
    expect(state.palettes).toHaveLength(MAX_PALETTES);
    expect(getSelectedPalette(state).name).toBe("Palette 10");
    expect(addPalette(state, "One too many", [{ hex: "#123456" }])).toBe(state);
  });

  it("renames, but ignores blank names", () => {
    const state = addPalette(createDefaultLibraryState(), "Skin", [{ hex: "#F1C27D" }]);
    const paletteId = getSelectedPalette(state).id;
    expect(getSelectedPalette(renamePalette(state, paletteId, "  Skin tones ")).name).toBe("Skin tones");
    expect(renamePalette(state, paletteId, "   ")).toBe(state);
  });

  it("never deletes the default palette; deleting the selected palette selects the default", () => {
    const state = addPalette(createDefaultLibraryState(), "Temp", [{ hex: "#123456" }]);
    expect(deletePalette(state, DEFAULT_PALETTE_ID)).toBe(state);
    const afterDelete = deletePalette(state, getSelectedPalette(state).id);
    expect(afterDelete.palettes).toHaveLength(1);
    expect(afterDelete.selectedPaletteId).toBe(DEFAULT_PALETTE_ID);
  });

  it("lets the default palette be edited and reset", () => {
    const edited = removeColorFromPalette(addColorToPalette(createDefaultLibraryState(), DEFAULT_PALETTE_ID, "#123456"), DEFAULT_PALETTE_ID, 0);
    expect(paletteHexes(edited, DEFAULT_PALETTE_ID)[0]).toBe("#00FF00");
    expect(paletteHexes(edited, DEFAULT_PALETTE_ID)).toContain("#123456");
    expect(resetDefaultPalette(edited).palettes[0]).toEqual(createDefaultLibraryState().palettes[0]);
  });

  it("keeps between 1 and 20 colours", () => {
    let state = addPalette(createDefaultLibraryState(), "One", [{ hex: "#123456" }]);
    const paletteId = getSelectedPalette(state).id;
    expect(removeColorFromPalette(state, paletteId, 0)).toBe(state);
    for (let index = 1; index < MAX_PALETTE_COLORS + 3; index += 1) {
      state = addColorToPalette(state, paletteId, "#ABCDEF");
    }
    expect(paletteHexes(state, paletteId)).toHaveLength(MAX_PALETTE_COLORS);
  });

  it("replaces a swatch and drops its now-wrong name", () => {
    const state = replaceColorInPalette(createDefaultLibraryState(), DEFAULT_PALETTE_ID, 0, "#ff8800");
    expect(state.palettes[0]!.colors[0]).toEqual({ hex: "#FF8800" });
  });

  it("moves a swatch to a new position", () => {
    const state = movePaletteColor(createDefaultLibraryState(), DEFAULT_PALETTE_ID, 0, 2);
    expect(paletteHexes(state, DEFAULT_PALETTE_ID).slice(0, 3)).toEqual(["#00FF00", "#0000FF", "#FF0000"]);
    const unchanged = createDefaultLibraryState();
    expect(movePaletteColor(unchanged, DEFAULT_PALETTE_ID, 0, 99)).toBe(unchanged);
  });
});

describe("stored data", () => {
  it("falls back to defaults for junk", () => {
    for (const junk of [null, 42, "text", [], { recentColors: "no", palettes: {} }]) {
      expect(parseStoredLibrary(junk)).toEqual(createDefaultLibraryState());
    }
  });

  it("keeps the valid parts and drops the rest", () => {
    const parsed = parseStoredLibrary({
      recentColors: ["#abcdef", "nope", "#ABCDEF", "#123456"],
      palettes: [
        { id: "palette-1", name: "Mine", colors: [{ hex: "#00ff00" }, { hex: "zzz" }] },
        { id: "palette-2", name: "Empty", colors: [] },
        { id: "palette-1", name: "Duplicate id", colors: [{ hex: "#000000" }] },
        "not a palette",
      ],
      selectedPaletteId: "palette-1",
    });
    expect(parsed.recentColors).toEqual(["#ABCDEF", "#123456"]);
    expect(parsed.palettes.map((palette) => palette.id)).toEqual([DEFAULT_PALETTE_ID, "palette-1"]);
    expect(paletteHexes(parsed, "palette-1")).toEqual(["#00FF00"]);
    expect(parsed.selectedPaletteId).toBe("palette-1");
  });

  it("ColorLibrary saves changes and reloads them", () => {
    const storage = createMemoryStorage();
    const firstSession = new ColorLibrary(storage);
    firstSession.update((state) => addRecentColor(state, "#FFA500"));
    firstSession.update((state) => addPalette(state, "Saved", [{ hex: "#101010" }]));
    const secondSession = new ColorLibrary(storage);
    expect(secondSession.getState()).toEqual(firstSession.getState());
  });

  it("ColorLibrary starts with defaults when storage holds broken JSON", () => {
    const storage = createMemoryStorage();
    storage.setItem("photoeditorlite.colors", "{broken");
    expect(new ColorLibrary(storage).getState()).toEqual(createDefaultLibraryState());
  });
});
