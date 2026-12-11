/**
 * Yes/no confirmation that uses the native dialog in Tauri and the browser's
 * confirm() elsewhere.
 */
import { isTauri } from "@tauri-apps/api/core";

/**
 * Asks the user to confirm a destructive action.
 * @param message - Question to show.
 * @param title - Dialog title.
 * @returns True when the user agreed.
 */
export async function confirmDestructiveAction(message: string, title: string): Promise<boolean> {
  if (isTauri()) {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    return ask(message, { title, kind: "warning" });
  }
  return window.confirm(message);
}
