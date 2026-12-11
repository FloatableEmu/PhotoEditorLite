/**
 * File access boundary. Inside the Tauri app, files go through native
 * dialogs and the fs plugin; the fs plugin may only touch paths the user just
 * picked in a dialog (see src-tauri/capabilities). In a plain browser (used
 * for development and automated tests) a file input and a download link are
 * used instead, so the rest of the app never knows which host it runs in.
 */
import { isTauri } from "@tauri-apps/api/core";
import { IMPORTABLE_EXTENSIONS } from "../io/image-decoder";

/** A file chosen by the user, already read into memory. */
export interface PickedFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** Description of a file type for save dialogs. */
export interface SaveFileType {
  readonly label: string;
  readonly extension: string;
  readonly mimeType: string;
}

export interface FileAccess {
  /** Lets the user pick one or more images. Resolves to [] when cancelled. */
  pickImagesToImport(): Promise<PickedFile[]>;
  /**
   * Asks where to save and writes the bytes.
   * @returns The saved path or name, or null when cancelled.
   */
  saveFile(suggestedName: string, fileType: SaveFileType, fileBytes: Uint8Array): Promise<string | null>;
}

/**
 * Picks the implementation that matches the current host.
 * @returns A FileAccess for Tauri or for the browser.
 */
export function createFileAccess(): FileAccess {
  return isTauri() ? new TauriFileAccess() : new BrowserFileAccess();
}

/** Native dialogs + fs plugin. Plugins are imported lazily so browser builds never load them. */
class TauriFileAccess implements FileAccess {
  async pickImagesToImport(): Promise<PickedFile[]> {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const { readFile } = await import("@tauri-apps/plugin-fs");
    const selection = await open({
      multiple: true,
      directory: false,
      filters: [{ name: "Images", extensions: [...IMPORTABLE_EXTENSIONS] }],
    });
    if (!selection) {
      return [];
    }
    const selectedPaths = Array.isArray(selection) ? selection : [selection];
    const pickedFiles: PickedFile[] = [];
    for (const selectedPath of selectedPaths) {
      pickedFiles.push({ name: selectedPath, bytes: await readFile(selectedPath) });
    }
    return pickedFiles;
  }

  async saveFile(suggestedName: string, fileType: SaveFileType, fileBytes: Uint8Array): Promise<string | null> {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { writeFile } = await import("@tauri-apps/plugin-fs");
    const chosenPath = await save({
      defaultPath: suggestedName,
      filters: [{ name: fileType.label, extensions: [fileType.extension] }],
    });
    if (!chosenPath) {
      return null;
    }
    await writeFile(chosenPath, fileBytes);
    return chosenPath;
  }
}

/** Development / test fallback using standard web APIs. */
class BrowserFileAccess implements FileAccess {
  async pickImagesToImport(): Promise<PickedFile[]> {
    const fileInput = document.getElementById("fallback-file-input") as HTMLInputElement | null;
    if (!fileInput) {
      throw new Error("Fallback file input is missing from the page.");
    }
    const chosenFiles = await new Promise<File[]>((resolve) => {
      fileInput.value = "";
      fileInput.onchange = () => resolve(Array.from(fileInput.files ?? []));
      fileInput.oncancel = () => resolve([]);
      fileInput.click();
    });
    return readBrowserFiles(chosenFiles);
  }

  async saveFile(suggestedName: string, fileType: SaveFileType, fileBytes: Uint8Array): Promise<string | null> {
    const fileBlob = new Blob([fileBytes as BlobPart], { type: fileType.mimeType });
    const objectUrl = URL.createObjectURL(fileBlob);
    const downloadLink = document.createElement("a");
    downloadLink.href = objectUrl;
    downloadLink.download = suggestedName;
    downloadLink.click();
    // Give the browser a moment to start the download before releasing the blob.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    return suggestedName;
  }
}

/**
 * Reads browser File objects (from a file input or a drop) into memory.
 * @param files - Files to read.
 * @returns Name and bytes for each file.
 */
export async function readBrowserFiles(files: readonly File[]): Promise<PickedFile[]> {
  return Promise.all(files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
}
