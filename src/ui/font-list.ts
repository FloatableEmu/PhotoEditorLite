/**
 * Fonts offered by the Text tool: a short list of common Windows fonts at
 * the top, then every font family installed on the PC.
 *
 * The installed list comes from the native side (DirectWrite) in the
 * desktop app. In a plain browser (development) it falls back to the Local
 * Font Access API when available, and otherwise to the common list only.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";

/** Common fonts shipped with Windows 10/11, shown first. */
export const COMMON_WINDOWS_FONTS: readonly string[] = [
  "Arial",
  "Arial Black",
  "Bahnschrift",
  "Calibri",
  "Cambria",
  "Candara",
  "Comic Sans MS",
  "Consolas",
  "Constantia",
  "Corbel",
  "Courier New",
  "Franklin Gothic Medium",
  "Gabriola",
  "Georgia",
  "Impact",
  "Lucida Console",
  "Palatino Linotype",
  "Segoe Print",
  "Segoe Script",
  "Segoe UI",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
];

/** Font used for new text until the user picks another. */
export const DEFAULT_TEXT_FONT = "Arial";

/** Shape of the Local Font Access API (not yet in TypeScript's DOM types). */
interface LocalFontData {
  readonly family: string;
}
type QueryLocalFonts = () => Promise<readonly LocalFontData[]>;

/**
 * Lists the installed font families.
 * @returns Sorted family names, or an empty list when they cannot be read.
 */
export async function loadInstalledFontFamilies(): Promise<string[]> {
  try {
    if (isTauri()) {
      return await invoke<string[]>("list_installed_font_families");
    }
    const queryLocalFonts = (window as unknown as { queryLocalFonts?: QueryLocalFonts }).queryLocalFonts;
    if (queryLocalFonts) {
      const fonts = await queryLocalFonts();
      return [...new Set(fonts.map((font) => font.family))].sort((first, second) => first.localeCompare(second));
    }
  } catch {
    // Permission refused or the command failed: the common list still works.
  }
  return [];
}

/**
 * Fills the font drop-down: "Common fonts" (only those installed, when the
 * installed list is known) then "All installed fonts". Each entry is shown
 * in its own font. Keeps the current choice selected.
 * @param select - The font <select>.
 * @param installedFamilies - Installed families (may be empty).
 */
export function populateFontSelect(select: HTMLSelectElement, installedFamilies: readonly string[]): void {
  const currentFamily = select.value || DEFAULT_TEXT_FONT;
  const installedLowerCase = new Set(installedFamilies.map((family) => family.toLowerCase()));
  const commonFamilies =
    installedFamilies.length === 0 ? COMMON_WINDOWS_FONTS : COMMON_WINDOWS_FONTS.filter((family) => installedLowerCase.has(family.toLowerCase()));
  select.replaceChildren(createFontGroup("Common fonts", commonFamilies));
  if (installedFamilies.length > 0) {
    select.appendChild(createFontGroup("All installed fonts", installedFamilies));
  }
  selectFontFamily(select, currentFamily);
}

/**
 * Selects a family in the drop-down, adding it at the top when it is not
 * listed (a text layer made with a font that is no longer installed).
 * @param select - The font <select>.
 * @param family - Family to select.
 */
export function selectFontFamily(select: HTMLSelectElement, family: string): void {
  const existing = Array.from(select.options).find((option) => option.value === family);
  if (existing) {
    existing.selected = true;
    return;
  }
  const missingOption = createFontOption(family);
  missingOption.textContent = `${family} (not installed)`;
  select.prepend(missingOption);
  missingOption.selected = true;
}

/** @returns An <optgroup> with one option per family. */
function createFontGroup(label: string, families: readonly string[]): HTMLOptGroupElement {
  const group = window.document.createElement("optgroup");
  group.label = label;
  for (const family of families) {
    group.appendChild(createFontOption(family));
  }
  return group;
}

/** @returns An option showing the family name in that font. */
function createFontOption(family: string): HTMLOptionElement {
  const option = window.document.createElement("option");
  option.value = family;
  option.textContent = family;
  option.style.fontFamily = `"${family.replace(/["\\]/g, "")}", sans-serif`;
  return option;
}
