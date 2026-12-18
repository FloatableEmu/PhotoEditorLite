/**
 * User-configurable hotkeys, stored as text such as "Z", "Ctrl+Alt+W" or
 * "Shift+F2". Letters and digits come from the physical key (event.code) so a
 * hotkey keeps working whatever the keyboard layout's Shift/AltGr output is.
 */

/** Keys that never make a hotkey on their own. */
const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"]);

/**
 * Keys the app already uses for something that can't be overridden
 * (Space pans, [ ] size the brush, Tab/Enter/Escape drive dialogs and focus,
 * Delete/Backspace clear pixels or layers).
 */
const ALWAYS_RESERVED_KEYS = new Set(["Space", "[", "]", "Tab", "Enter", "Escape", "Delete", "Backspace"]);

/**
 * Turns a key press into hotkey text.
 * @param event - The keydown event.
 * @returns Text such as "Ctrl+Shift+Z", or null for a press of a modifier alone.
 */
export function describeHotkey(event: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) {
    return null;
  }
  const modifierNames = [
    event.ctrlKey || event.metaKey ? "Ctrl" : "",
    event.altKey ? "Alt" : "",
    event.shiftKey ? "Shift" : "",
  ].filter((name) => name !== "");
  return [...modifierNames, readKeyName(event)].join("+");
}

/**
 * @param event - The keydown event.
 * @param hotkey - Stored hotkey text; empty means no hotkey.
 * @returns True when the press is exactly that hotkey (same modifiers too).
 */
export function matchesHotkey(event: KeyboardEvent, hotkey: string): boolean {
  return hotkey !== "" && describeHotkey(event) === hotkey;
}

/**
 * Checks a new hotkey against keys the app already uses.
 * @param hotkey - Candidate hotkey text.
 * @param appShortcutKeys - The app's own shortcuts in its "Ctrl+key" form (key lower-case).
 * @returns Why the hotkey can't be used, or null when it is free.
 */
export function findHotkeyConflict(hotkey: string, appShortcutKeys: readonly string[]): string | null {
  // Split off the modifier prefix so a "+" key ("Ctrl++") survives.
  const modifierPrefix = /^(?:(?:Ctrl|Alt|Shift)\+)*/.exec(hotkey)?.[0] ?? "";
  const keyName = hotkey.slice(modifierPrefix.length);
  const modifierNames = modifierPrefix.split("+").filter((name) => name !== "");
  if (modifierNames.length === 0 && ALWAYS_RESERVED_KEYS.has(keyName)) {
    return `${hotkey} is already used by the app.`;
  }
  // The app's shortcuts ignore Shift and Alt, so only a plain or Ctrl-only press can collide.
  const usesOnlyCtrl = modifierNames.every((name) => name === "Ctrl");
  const appForm = `${modifierNames.includes("Ctrl") ? "Ctrl+" : ""}${keyName.toLowerCase()}`;
  if (usesOnlyCtrl && appShortcutKeys.includes(appForm)) {
    return `${hotkey} is already a shortcut.`;
  }
  return null;
}

/**
 * @param event - The keydown event.
 * @returns A layout-independent name for the key: "Z", "5", "F2", "Space", or event.key otherwise.
 */
function readKeyName(event: KeyboardEvent): string {
  if (/^Key[A-Z]$/.test(event.code)) {
    return event.code.slice(3);
  }
  if (/^(Digit|Numpad)[0-9]$/.test(event.code)) {
    return event.code.slice(-1);
  }
  if (event.code === "Space") {
    return "Space";
  }
  return event.key.length === 1 ? event.key.toUpperCase() : event.key;
}
