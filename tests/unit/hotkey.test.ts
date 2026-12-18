import { describe, expect, it } from "vitest";
import { describeHotkey, findHotkeyConflict, matchesHotkey } from "../../src/ui/hotkey";

/** Minimal stand-in for a KeyboardEvent (vitest runs without a DOM). */
function keyPress(key: string, code: string, modifiers: Partial<Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "metaKey">> = {}): KeyboardEvent {
  return { key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...modifiers } as KeyboardEvent;
}

const APP_SHORTCUTS = ["Ctrl+z", "Ctrl+0", "Ctrl++", "m", "h", "w"];

describe("describeHotkey", () => {
  it("names letters by physical key, with modifiers in a fixed order", () => {
    expect(describeHotkey(keyPress("z", "KeyZ"))).toBe("Z");
    expect(describeHotkey(keyPress("Ω", "KeyZ", { altKey: true, ctrlKey: true }))).toBe("Ctrl+Alt+Z");
    expect(describeHotkey(keyPress("!", "Digit1", { shiftKey: true }))).toBe("Shift+1");
    expect(describeHotkey(keyPress("F2", "F2"))).toBe("F2");
  });

  it("ignores a modifier pressed alone", () => {
    expect(describeHotkey(keyPress("Control", "ControlLeft", { ctrlKey: true }))).toBeNull();
  });
});

describe("matchesHotkey", () => {
  it("needs the exact modifiers", () => {
    expect(matchesHotkey(keyPress("z", "KeyZ"), "Z")).toBe(true);
    expect(matchesHotkey(keyPress("z", "KeyZ", { ctrlKey: true }), "Z")).toBe(false);
    expect(matchesHotkey(keyPress("z", "KeyZ"), "")).toBe(false);
  });
});

describe("findHotkeyConflict", () => {
  it("refuses the app's own shortcuts and reserved keys", () => {
    expect(findHotkeyConflict("Ctrl+Z", APP_SHORTCUTS)).not.toBeNull();
    expect(findHotkeyConflict("H", APP_SHORTCUTS)).not.toBeNull();
    expect(findHotkeyConflict("Ctrl++", APP_SHORTCUTS)).not.toBeNull();
    expect(findHotkeyConflict("Space", APP_SHORTCUTS)).not.toBeNull();
    expect(findHotkeyConflict("Escape", APP_SHORTCUTS)).not.toBeNull();
  });

  it("allows free keys and Alt/Shift variants", () => {
    expect(findHotkeyConflict("Z", APP_SHORTCUTS)).toBeNull();
    expect(findHotkeyConflict("Alt+W", APP_SHORTCUTS)).toBeNull();
    expect(findHotkeyConflict("Shift+Space", APP_SHORTCUTS)).toBeNull();
  });
});
