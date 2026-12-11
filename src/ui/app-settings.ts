/**
 * User preferences that outlive a session, stored in localStorage (the
 * Tauri webview keeps it per app). Unknown or corrupt stored values fall
 * back to the defaults, so a bad entry can never stop the app starting.
 */

/** Every setting, with its type. */
export interface SettingsValues {
  /**
   * Paint Bucket behaviour.
   * false: the fill changes the active layer's own pixels.
   * true: the fill goes on a new layer just above the active one.
   */
  readonly fillCreatesNewLayer: boolean;
}

const DEFAULT_SETTINGS: SettingsValues = { fillCreatesNewLayer: false };
const SETTINGS_STORAGE_KEY = "photoeditorlite.settings";

export class AppSettings {
  private values: SettingsValues;

  constructor() {
    this.values = loadStoredSettings();
  }

  /** @returns The current settings. */
  get(): SettingsValues {
    return this.values;
  }

  /**
   * Changes some settings and saves them.
   * @param changes - Settings to change; others keep their values.
   */
  update(changes: Partial<SettingsValues>): void {
    this.values = { ...this.values, ...changes };
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(this.values));
    } catch {
      // Storage can be full or disabled; the setting still applies for this session.
    }
  }
}

/**
 * Reads saved settings, keeping only known keys with the right type.
 * @returns Saved settings merged over the defaults.
 */
function loadStoredSettings(): SettingsValues {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(SETTINGS_STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null) {
      return DEFAULT_SETTINGS;
    }
    const storedFillMode = (parsed as Record<string, unknown>).fillCreatesNewLayer;
    return {
      fillCreatesNewLayer: typeof storedFillMode === "boolean" ? storedFillMode : DEFAULT_SETTINGS.fillCreatesNewLayer,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/**
 * Connects the Settings dialog's controls to the settings. Changes apply as
 * soon as a control changes; the dialog only needs a Close button.
 * @param dialog - The <dialog> element; controls are found by data-setting.
 * @param settings - Settings to read and update.
 * @returns A function that shows the dialog with the current values.
 */
export function bindSettingsDialog(dialog: HTMLDialogElement, settings: AppSettings): () => void {
  const fillModeCheckbox = dialog.querySelector<HTMLInputElement>('[data-setting="fillCreatesNewLayer"]');
  if (!fillModeCheckbox) {
    throw new Error('Settings dialog is missing [data-setting="fillCreatesNewLayer"]');
  }
  fillModeCheckbox.addEventListener("change", () => settings.update({ fillCreatesNewLayer: fillModeCheckbox.checked }));
  return () => {
    fillModeCheckbox.checked = settings.get().fillCreatesNewLayer;
    dialog.showModal();
  };
}
