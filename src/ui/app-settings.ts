/**
 * User preferences that outlive a session, stored in localStorage (the
 * Tauri webview keeps it per app). Unknown or corrupt stored values fall
 * back to the defaults, so a bad entry can never stop the app starting.
 */
import { describeHotkey, findHotkeyConflict } from "./hotkey";

/** Every setting, with its type. */
export interface SettingsValues {
  /**
   * Paint Bucket behaviour.
   * false: the fill changes the active layer's own pixels.
   * true: the fill goes on a new layer just above the active one.
   */
  readonly fillCreatesNewLayer: boolean;
  /** What a plain mouse wheel / two-finger swipe does: pan the view or zoom it. */
  readonly wheelMode: WheelMode;
  /** Multiplier on pinch and wheel zoom speed (1 = one 15% step per mouse notch). */
  readonly zoomSensitivity: number;
  /** Hotkey that switches wheelMode, as hotkey text ("Z", "Ctrl+Alt+W"); empty = none. */
  readonly wheelModeToggleKey: string;
}

export type WheelMode = "pan" | "zoom";

/** Allowed range for zoomSensitivity; matches the Settings dialog slider. */
export const ZOOM_SENSITIVITY_MIN = 0.2;
export const ZOOM_SENSITIVITY_MAX = 3;

const DEFAULT_SETTINGS: SettingsValues = { fillCreatesNewLayer: false, wheelMode: "pan", zoomSensitivity: 1, wheelModeToggleKey: "Z" };
const SETTINGS_STORAGE_KEY = "photoeditorlite.settings";

export type SettingsListener = (values: SettingsValues) => void;

export class AppSettings {
  private values: SettingsValues;
  private readonly listeners = new Set<SettingsListener>();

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
    for (const listener of this.listeners) {
      listener(this.values);
    }
  }

  /**
   * @param listener - Called after every update with the new settings.
   */
  subscribe(listener: SettingsListener): void {
    this.listeners.add(listener);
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
    const stored = parsed as Record<string, unknown>;
    return {
      fillCreatesNewLayer: typeof stored.fillCreatesNewLayer === "boolean" ? stored.fillCreatesNewLayer : DEFAULT_SETTINGS.fillCreatesNewLayer,
      wheelMode: stored.wheelMode === "pan" || stored.wheelMode === "zoom" ? stored.wheelMode : DEFAULT_SETTINGS.wheelMode,
      zoomSensitivity: readZoomSensitivity(stored.zoomSensitivity),
      wheelModeToggleKey: typeof stored.wheelModeToggleKey === "string" ? stored.wheelModeToggleKey : DEFAULT_SETTINGS.wheelModeToggleKey,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/**
 * @param value - Stored or typed sensitivity.
 * @returns The value clamped to the allowed range, or the default when it isn't a finite number.
 */
export function readZoomSensitivity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SETTINGS.zoomSensitivity;
  }
  return Math.min(ZOOM_SENSITIVITY_MAX, Math.max(ZOOM_SENSITIVITY_MIN, value));
}

/**
 * Connects the Settings dialog's controls to the settings. Changes apply as
 * soon as a control changes; the dialog only needs a Close button.
 * @param dialog - The <dialog> element; controls are found by data-setting.
 * @param settings - Settings to read and update.
 * @param appShortcutKeys - The app's own shortcuts, so the hotkey field can refuse them.
 * @returns A function that shows the dialog with the current values.
 */
export function bindSettingsDialog(dialog: HTMLDialogElement, settings: AppSettings, appShortcutKeys: readonly string[]): () => void {
  const fillModeCheckbox = requireSettingControl<HTMLInputElement>(dialog, "fillCreatesNewLayer");
  const wheelModeSelect = requireSettingControl<HTMLSelectElement>(dialog, "wheelMode");
  const sensitivitySlider = requireSettingControl<HTMLInputElement>(dialog, "zoomSensitivity");
  const sensitivityLabel = requireSettingControl<HTMLOutputElement>(dialog, "zoomSensitivityValue");
  const hotkeyButton = requireSettingControl<HTMLButtonElement>(dialog, "wheelModeToggleKey");
  const hotkeyClearButton = requireSettingControl<HTMLButtonElement>(dialog, "wheelModeToggleKeyClear");
  const hotkeyMessage = requireSettingControl<HTMLElement>(dialog, "wheelModeToggleKeyMessage");

  fillModeCheckbox.addEventListener("change", () => settings.update({ fillCreatesNewLayer: fillModeCheckbox.checked }));
  wheelModeSelect.addEventListener("change", () => settings.update({ wheelMode: wheelModeSelect.value === "zoom" ? "zoom" : "pan" }));
  sensitivitySlider.addEventListener("input", () => {
    settings.update({ zoomSensitivity: readZoomSensitivity(Number(sensitivitySlider.value)) });
    sensitivityLabel.textContent = formatSensitivity(settings.get().zoomSensitivity);
  });
  bindHotkeyCapture(hotkeyButton, hotkeyClearButton, hotkeyMessage, settings, appShortcutKeys);
  // The status bar or the hotkey can change the wheel mode while the dialog is open.
  settings.subscribe((values) => {
    wheelModeSelect.value = values.wheelMode;
  });

  return () => {
    const values = settings.get();
    fillModeCheckbox.checked = values.fillCreatesNewLayer;
    wheelModeSelect.value = values.wheelMode;
    sensitivitySlider.value = String(values.zoomSensitivity);
    sensitivityLabel.textContent = formatSensitivity(values.zoomSensitivity);
    hotkeyButton.textContent = describeStoredHotkey(values.wheelModeToggleKey);
    hotkeyMessage.textContent = "";
    dialog.showModal();
  };
}

/**
 * Hotkey field: click the button, then press the key combination. Escape
 * cancels (without closing the dialog); a key the app already uses is refused
 * with a reason.
 */
function bindHotkeyCapture(
  hotkeyButton: HTMLButtonElement,
  clearButton: HTMLButtonElement,
  messageElement: HTMLElement,
  settings: AppSettings,
  appShortcutKeys: readonly string[],
): void {
  let isCapturing = false;
  const stopCapture = (): void => {
    isCapturing = false;
    hotkeyButton.classList.remove("capturing");
    hotkeyButton.textContent = describeStoredHotkey(settings.get().wheelModeToggleKey);
  };
  hotkeyButton.addEventListener("click", () => {
    isCapturing = true;
    hotkeyButton.classList.add("capturing");
    hotkeyButton.textContent = "Press a key…";
    messageElement.textContent = "Escape cancels.";
  });
  hotkeyButton.addEventListener("blur", () => {
    if (isCapturing) {
      stopCapture();
      messageElement.textContent = "";
    }
  });
  hotkeyButton.addEventListener("keydown", (event) => {
    if (!isCapturing) {
      return;
    }
    // While capturing, every key belongs to the field: no button presses, no dialog close.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      stopCapture();
      messageElement.textContent = "";
      return;
    }
    const hotkey = describeHotkey(event);
    if (!hotkey) {
      return;
    }
    const conflict = findHotkeyConflict(hotkey, appShortcutKeys);
    if (conflict) {
      messageElement.textContent = `${conflict} Try another key.`;
      return;
    }
    settings.update({ wheelModeToggleKey: hotkey });
    stopCapture();
    messageElement.textContent = "";
  });
  clearButton.addEventListener("click", () => {
    settings.update({ wheelModeToggleKey: "" });
    stopCapture();
    messageElement.textContent = "";
  });
}

/**
 * @param dialog - Settings dialog.
 * @param settingName - Value of the control's data-setting attribute.
 * @returns The control.
 * @throws If the dialog markup lacks it.
 */
function requireSettingControl<ControlElement extends HTMLElement>(dialog: HTMLDialogElement, settingName: string): ControlElement {
  const control = dialog.querySelector<ControlElement>(`[data-setting="${settingName}"]`);
  if (!control) {
    throw new Error(`Settings dialog is missing [data-setting="${settingName}"]`);
  }
  return control;
}

/** @returns Sensitivity as shown beside the slider, e.g. "1.0×". */
function formatSensitivity(sensitivity: number): string {
  return `${sensitivity.toFixed(1)}×`;
}

/**
 * @param hotkey - Stored hotkey text.
 * @returns Text for buttons and tooltips; "None" when no hotkey is set.
 */
export function describeStoredHotkey(hotkey: string): string {
  return hotkey === "" ? "None" : hotkey;
}
