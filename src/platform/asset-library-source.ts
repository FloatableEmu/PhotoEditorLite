/**
 * Reads an asset library: a folder (with subfolders) of images the user
 * wants to drop into compositions. Tauri walks the folder on disk and
 * remembers it between launches; the browser fallback uses a one-off
 * folder picker (used in development and tests).
 *
 * Only metadata is gathered up front. File bytes are read on demand, one
 * file at a time, so a large library never sits in memory.
 */
import { isTauri } from "@tauri-apps/api/core";
import { getFileExtension, IMPORTABLE_EXTENSIONS } from "../io/image-decoder";

/** One image file in the library. */
export interface AssetEntry {
  /** Subfolder path relative to the library root ("" for files at the root). */
  readonly groupName: string;
  readonly fileName: string;
  /** Reads the encoded file. */
  readBytes(): Promise<Uint8Array>;
}

/** A scanned library folder. */
export interface AssetLibrary {
  readonly displayName: string;
  readonly entries: readonly AssetEntry[];
  /** True when the scan stopped at MAX_LIBRARY_ENTRIES. */
  readonly wasTruncated: boolean;
}

export interface AssetLibrarySource {
  /** Asks the user for a folder and scans it. Resolves to null when cancelled. */
  pickLibrary(): Promise<AssetLibrary | null>;
  /** Re-opens the folder chosen in a previous session, if any. */
  restoreLibrary(): Promise<AssetLibrary | null>;
}

/** Stop scanning after this many images, to keep the panel responsive. */
export const MAX_LIBRARY_ENTRIES = 2000;
/** Subfolder depth limit, guarding against huge or cyclic trees. */
const MAX_FOLDER_DEPTH = 6;
const REMEMBERED_FOLDER_KEY = "photoeditorlite.assetLibraryFolder";

/**
 * @returns The library source matching the current host.
 */
export function createAssetLibrarySource(): AssetLibrarySource {
  return isTauri() ? new TauriAssetLibrarySource() : new BrowserAssetLibrarySource();
}

/**
 * @param fileName - File name.
 * @returns True for file types the importer can decode.
 */
export function isImportableAsset(fileName: string): boolean {
  return (IMPORTABLE_EXTENSIONS as readonly string[]).includes(getFileExtension(fileName));
}

/**
 * Sorts entries by group, then file name, using natural number order
 * ("plant2" before "plant10").
 */
function sortEntries(entries: AssetEntry[]): AssetEntry[] {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return entries.sort(
    (first, second) => collator.compare(first.groupName, second.groupName) || collator.compare(first.fileName, second.fileName),
  );
}

/**
 * Walks a folder on disk. The folder becomes readable because the dialog
 * plugin adds the picked directory (recursively) to the fs scope; the
 * persisted-scope plugin keeps that grant across restarts.
 */
class TauriAssetLibrarySource implements AssetLibrarySource {
  async pickLibrary(): Promise<AssetLibrary | null> {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const chosenFolder = await open({ directory: true, multiple: false, recursive: true });
    if (typeof chosenFolder !== "string") {
      return null;
    }
    localStorage.setItem(REMEMBERED_FOLDER_KEY, chosenFolder);
    return this.scanFolder(chosenFolder);
  }

  async restoreLibrary(): Promise<AssetLibrary | null> {
    const rememberedFolder = localStorage.getItem(REMEMBERED_FOLDER_KEY);
    if (!rememberedFolder) {
      return null;
    }
    try {
      return await this.scanFolder(rememberedFolder);
    } catch {
      // Folder moved, deleted, or no longer in scope: forget it quietly.
      localStorage.removeItem(REMEMBERED_FOLDER_KEY);
      return null;
    }
  }

  /** Recursively lists importable images under the root folder. */
  private async scanFolder(rootFolder: string): Promise<AssetLibrary> {
    const { readDir, readFile } = await import("@tauri-apps/plugin-fs");
    const { join } = await import("@tauri-apps/api/path");
    const entries: AssetEntry[] = [];
    let wasTruncated = false;

    const visitFolder = async (folderPath: string, groupName: string, depth: number): Promise<void> => {
      for (const directoryEntry of await readDir(folderPath)) {
        if (entries.length >= MAX_LIBRARY_ENTRIES) {
          wasTruncated = true;
          return;
        }
        // Symlinks are skipped so the walk cannot leave the chosen folder or loop.
        if (directoryEntry.isSymlink) {
          continue;
        }
        const entryPath = await join(folderPath, directoryEntry.name);
        if (directoryEntry.isDirectory && depth < MAX_FOLDER_DEPTH) {
          const childGroup = groupName ? `${groupName}/${directoryEntry.name}` : directoryEntry.name;
          await visitFolder(entryPath, childGroup, depth + 1);
        } else if (directoryEntry.isFile && isImportableAsset(directoryEntry.name)) {
          entries.push({ groupName, fileName: directoryEntry.name, readBytes: () => readFile(entryPath) });
        }
      }
    };

    await visitFolder(rootFolder, "", 0);
    const displayName = rootFolder.split(/[\\/]/).filter(Boolean).pop() ?? rootFolder;
    return { displayName, entries: sortEntries(entries), wasTruncated };
  }
}

/** Uses <input webkitdirectory>, which hands over every file in the chosen folder. */
class BrowserAssetLibrarySource implements AssetLibrarySource {
  async pickLibrary(): Promise<AssetLibrary | null> {
    const folderInput = document.createElement("input");
    folderInput.type = "file";
    folderInput.webkitdirectory = true;
    folderInput.multiple = true;
    const chosenFiles = await new Promise<File[]>((resolve) => {
      folderInput.onchange = () => resolve(Array.from(folderInput.files ?? []));
      folderInput.oncancel = () => resolve([]);
      folderInput.click();
    });
    if (chosenFiles.length === 0) {
      return null;
    }
    const importableFiles = chosenFiles.filter((file) => isImportableAsset(file.name));
    const keptFiles = importableFiles.slice(0, MAX_LIBRARY_ENTRIES);
    const entries = keptFiles.map((file): AssetEntry => {
      // webkitRelativePath is "root/sub/dir/file.png"; drop root and file name.
      const pathParts = file.webkitRelativePath.split("/");
      return {
        groupName: pathParts.slice(1, -1).join("/"),
        fileName: file.name,
        readBytes: async () => new Uint8Array(await file.arrayBuffer()),
      };
    });
    const displayName = chosenFiles[0]!.webkitRelativePath.split("/")[0] ?? "Assets";
    return { displayName, entries: sortEntries(entries), wasTruncated: importableFiles.length > keptFiles.length };
  }

  async restoreLibrary(): Promise<AssetLibrary | null> {
    // Browsers cannot reopen a folder without a fresh user gesture.
    return null;
  }
}
