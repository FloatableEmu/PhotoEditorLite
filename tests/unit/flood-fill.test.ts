import { describe, expect, it } from "vitest";
import { createImageLayer } from "../../src/document/document-model";
import {
  computeFillMask,
  computeFillRegion,
  countMaskedPixels,
  createImageFromMask,
  mapDocumentPointToSourcePixel,
  paintMaskOverImage,
  parseHexColor,
  type RgbaImage,
} from "../../src/document/flood-fill";

/**
 * Builds an image from rows of characters: "." white, "#" black,
 * "g" near-white grey (250), " " transparent with junk RGB.
 */
function imageFromRows(rows: readonly string[]): RgbaImage {
  const width = rows[0]!.length;
  const height = rows.length;
  const pixels = new Uint8Array(width * height * 4);
  const colourByCharacter: Record<string, number[]> = {
    ".": [255, 255, 255, 255],
    "#": [0, 0, 0, 255],
    g: [250, 250, 250, 255],
    " ": [17, 99, 3, 0],
  };
  rows.forEach((row, rowIndex) => {
    [...row].forEach((character, columnIndex) => {
      pixels.set(colourByCharacter[character]!, (rowIndex * width + columnIndex) * 4);
    });
  });
  return { width, height, pixels };
}

/** Renders a mask back to rows of "1"/"0" for readable assertions. */
function maskToRows(mask: Uint8Array, width: number): string[] {
  const rows: string[] = [];
  for (let start = 0; start < mask.length; start += width) {
    rows.push([...mask.subarray(start, start + width)].join(""));
  }
  return rows;
}

const fullRegion = (image: RgbaImage) => ({ x: 0, y: 0, width: image.width, height: image.height });
const exact = { tolerance: 0, contiguous: true };

describe("flood fill mask", () => {
  it("stops at a wall when contiguous", () => {
    const image = imageFromRows(["..#..", "..#..", "..#.."]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    expect(maskToRows(mask, 5)).toEqual(["11000", "11000", "11000"]);
  });

  it("fills every matching pixel when not contiguous", () => {
    const image = imageFromRows(["..#..", "..#.."]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 0, contiguous: false });
    expect(maskToRows(mask, 5)).toEqual(["11011", "11011"]);
  });

  it("follows a U-shaped path that turns back upwards", () => {
    const image = imageFromRows([
      ".#...",
      ".#.#.",
      ".#.#.",
      "...#.",
      "####.",
    ]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    expect(maskToRows(mask, 5)).toEqual(["10111", "10101", "10101", "11101", "00001"]);
  });

  it("includes similar colours within the tolerance only", () => {
    const image = imageFromRows(["..g##"]);
    const strict = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    const loose = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 5, contiguous: true });
    expect(maskToRows(strict, 5)).toEqual(["11000"]);
    expect(maskToRows(loose, 5)).toEqual(["11100"]);
  });

  it("treats every fully transparent pixel as the same colour", () => {
    const image = imageFromRows(["  #"]);
    image.pixels.set([200, 0, 0, 0], 4); // second pixel: different junk RGB, still alpha 0
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    expect(maskToRows(mask, 3)).toEqual(["110"]);
  });

  it("never leaves the given region", () => {
    const image = imageFromRows(["....", "....", "...."]);
    const region = { x: 1, y: 1, width: 2, height: 2 };
    const contiguousMask = computeFillMask(image, region, { x: 1, y: 1 }, exact);
    const globalMask = computeFillMask(image, region, { x: 1, y: 1 }, { tolerance: 0, contiguous: false });
    expect(maskToRows(contiguousMask, 4)).toEqual(["0000", "0110", "0110"]);
    expect(maskToRows(globalMask, 4)).toEqual(["0000", "0110", "0110"]);
    expect(countMaskedPixels(contiguousMask)).toBe(4);
  });
});

describe("applying a fill", () => {
  const red = { red: 255, green: 0, blue: 0, alpha: 255 };

  it("paints over a copy and leaves the original untouched", () => {
    const image = imageFromRows([".#"]);
    const original = new Uint8Array(image.pixels);
    const painted = paintMaskOverImage(image, new Uint8Array([1, 0]), red);
    expect([...painted]).toEqual([255, 0, 0, 255, 0, 0, 0, 255]);
    expect(image.pixels).toEqual(original);
  });

  it("builds a new-layer image that is transparent outside the fill", () => {
    const pixels = createImageFromMask(2, 1, new Uint8Array([0, 1]), red);
    expect([...pixels]).toEqual([0, 0, 0, 0, 255, 0, 0, 255]);
  });

  it("parses colour picker values", () => {
    expect(parseHexColor("#1a2B3c")).toEqual({ red: 26, green: 43, blue: 60, alpha: 255 });
    expect(parseHexColor("nonsense")).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
  });
});

describe("mapping a click to a source pixel", () => {
  const layer = createImageLayer({ name: "photo", pixelSourceId: "source", sourceWidth: 10, sourceHeight: 8, positionX: 100, positionY: 50 });

  it("maps document pixels to source pixels", () => {
    expect(mapDocumentPointToSourcePixel(layer, { x: 103.5, y: 52.5 })).toEqual({ x: 3, y: 2 });
    expect(mapDocumentPointToSourcePixel(layer, { x: 99.5, y: 52.5 })).toBeNull();
  });

  it("only accepts clicks inside the visible crop window", () => {
    // Keep source columns 2..5 and rows 1..6, shown at the same scale.
    const cropped = {
      ...layer,
      sourceCrop: { x: 2, y: 1, width: 4, height: 6 },
      cornerQuad: [
        { x: 102, y: 51 },
        { x: 106, y: 51 },
        { x: 106, y: 57 },
        { x: 102, y: 57 },
      ] as const,
    };
    expect(computeFillRegion(cropped)).toEqual({ x: 2, y: 1, width: 4, height: 6 });
    expect(mapDocumentPointToSourcePixel(cropped, { x: 102.5, y: 51.5 })).toEqual({ x: 2, y: 1 });
    expect(mapDocumentPointToSourcePixel(cropped, { x: 101.5, y: 51.5 })).toBeNull();
  });
});
