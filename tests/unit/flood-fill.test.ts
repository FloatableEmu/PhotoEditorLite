import { describe, expect, it } from "vitest";
import { createImageLayer } from "../../src/document/document-model";
import {
  computeFillCoverage,
  computeFillMask,
  computeFillRegion,
  countMaskedPixels,
  createImageFromCoverage,
  mapDocumentPointToSourcePixel,
  paintCoverageOverImage,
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
    rows.push([...mask.subarray(start, start + width)].map((strength) => (strength === 255 ? "1" : strength === 0 ? "0" : "~")).join(""));
  }
  return rows;
}

const fullRegion = (image: RgbaImage) => ({ x: 0, y: 0, width: image.width, height: image.height });
const exact = { tolerance: 0, contiguous: true, edgeBlend: 0 };

describe("flood fill mask", () => {
  it("stops at a wall when contiguous", () => {
    const image = imageFromRows(["..#..", "..#..", "..#.."]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    expect(maskToRows(mask, 5)).toEqual(["11000", "11000", "11000"]);
  });

  it("fills every matching pixel when not contiguous", () => {
    const image = imageFromRows(["..#..", "..#.."]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 0, contiguous: false, edgeBlend: 0 });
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
    const loose = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 5, contiguous: true, edgeBlend: 0 });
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
    const globalMask = computeFillMask(image, region, { x: 1, y: 1 }, { tolerance: 0, contiguous: false, edgeBlend: 0 });
    expect(maskToRows(contiguousMask, 4)).toEqual(["0000", "0110", "0110"]);
    expect(maskToRows(globalMask, 4)).toEqual(["0000", "0110", "0110"]);
    expect(countMaskedPixels(contiguousMask)).toBe(4);
  });
});

describe("edge blend by colour closeness", () => {
  /** One row of grey levels, all opaque. */
  const greyRow = (levels: number[]): RgbaImage => {
    const pixels = new Uint8Array(levels.length * 4);
    levels.forEach((level, index) => pixels.set([level, level, level, 255], index * 4));
    return { width: levels.length, height: 1, pixels };
  };

  it("partly fills pixels just past the tolerance, weaker the further they are", () => {
    // Clicked white; anti-aliased edge 245, 235, then a black outline.
    const image = greyRow([255, 255, 245, 235, 0]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 5, contiguous: false, edgeBlend: 40 });
    expect(mask[0]).toBe(255);
    expect(mask[1]).toBe(255);
    // 245 is 5 past the tolerance, 235 is 15 past: both partial, the first stronger.
    expect(mask[2]!).toBeGreaterThan(mask[3]!);
    expect(mask[3]!).toBeGreaterThan(0);
    expect(mask[2]!).toBeLessThan(255);
    expect(mask[4]).toBe(0); // black is far outside the band
  });

  it("only blends pixels touching the full fill when contiguous, so it cannot leak", () => {
    // 245 next to the fill blends; the 245 beyond the outline stays untouched.
    const image = greyRow([255, 255, 245, 0, 245, 255]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, { tolerance: 0, contiguous: true, edgeBlend: 20 });
    expect(maskToRows(mask, 6)).toEqual(["11~000"]);
  });

  it("changes nothing when set to 0", () => {
    const image = greyRow([255, 250, 0]);
    const mask = computeFillMask(image, fullRegion(image), { x: 0, y: 0 }, exact);
    expect(maskToRows(mask, 3)).toEqual(["100"]);
    expect(countMaskedPixels(mask)).toBe(1);
  });
});

describe("applying a fill", () => {
  const red = { red: 255, green: 0, blue: 0, alpha: 255 };
  const hardCoverage = (mask: number[], width: number) =>
    computeFillCoverage(new Uint8Array(mask.map((isFilled) => isFilled * 255)), width, { x: 0, y: 0, width, height: mask.length / width }, 0)!;

  it("paints over a copy and leaves the original untouched", () => {
    const image = imageFromRows([".#"]);
    const original = new Uint8Array(image.pixels);
    const painted = paintCoverageOverImage(image, hardCoverage([1, 0], 2), red);
    expect([...painted]).toEqual([255, 0, 0, 255, 0, 0, 0, 255]);
    expect(image.pixels).toEqual(original);
  });

  it("builds a new-layer image that is transparent outside the fill", () => {
    const pixels = createImageFromCoverage(2, 1, hardCoverage([0, 1], 2), red);
    expect([...pixels]).toEqual([0, 0, 0, 0, 255, 0, 0, 255]);
  });

  it("returns no coverage for an empty mask", () => {
    expect(computeFillCoverage(new Uint8Array(4), 2, { x: 0, y: 0, width: 2, height: 2 }, 3)).toBeNull();
  });

  it("parses colour picker values", () => {
    expect(parseHexColor("#1a2B3c")).toEqual({ red: 26, green: 43, blue: 60, alpha: 255 });
    expect(parseHexColor("nonsense")).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
  });
});

describe("feathering", () => {
  // 20x5 image, left 10 columns filled.
  const width = 20;
  const height = 5;
  const region = { x: 0, y: 0, width, height };
  const halfMask = new Uint8Array(width * height).map((_, pixelIndex) => (pixelIndex % width < 10 ? 255 : 0));

  it("fades the edge smoothly across both sides of it", () => {
    const coverage = computeFillCoverage(halfMask, width, region, 4)!;
    const row = [...coverage.values.subarray(2 * coverage.box.width, 3 * coverage.box.width)];
    // Coverage falls monotonically from the inside to the outside of the edge.
    for (let columnIndex = 1; columnIndex < row.length; columnIndex += 1) {
      expect(row[columnIndex]!).toBeLessThanOrEqual(row[columnIndex - 1]! + 1e-6);
    }
    expect(row[0]).toBeCloseTo(1, 5);
    expect(row[9]!).toBeGreaterThan(0.5);
    expect(row[10]!).toBeLessThan(0.5);
    expect(row[10]!).toBeGreaterThan(0);
    // The fade stops 2 x ceil(radius / 2) = 4 pixels past the edge; nothing beyond is touched.
    expect(coverage.box.width).toBe(14);
    expect(row[row.length - 1]!).toBeLessThan(0.1);
  });

  it("keeps a fill that reaches the layer edge solid at that edge", () => {
    const coverage = computeFillCoverage(halfMask, width, region, 4)!;
    // Top and bottom rows touch the image edge: still fully covered at column 0.
    expect(coverage.values[0]).toBeCloseTo(1, 5);
    expect(coverage.values[(height - 1) * coverage.box.width]).toBeCloseTo(1, 5);
  });

  it("never spreads outside the fill region", () => {
    const cropRegion = { x: 0, y: 0, width: 12, height };
    const coverage = computeFillCoverage(halfMask, width, cropRegion, 8)!;
    expect(coverage.box.x + coverage.box.width).toBeLessThanOrEqual(12);
  });

  it("blends partial coverage over the existing pixel", () => {
    const image = imageFromRows([".".repeat(width), ".".repeat(width), ".".repeat(width), ".".repeat(width), ".".repeat(width)]);
    const coverage = computeFillCoverage(halfMask, width, region, 4)!;
    const painted = paintCoverageOverImage(image, coverage, { red: 0, green: 0, blue: 0, alpha: 255 });
    const greyAt = (columnIndex: number) => painted[(2 * width + columnIndex) * 4]!;
    expect(greyAt(0)).toBe(0); // fully filled with black
    expect(greyAt(10)).toBeGreaterThan(0); // partly black
    expect(greyAt(10)).toBeLessThan(255);
    expect(greyAt(19)).toBe(255); // untouched white
    expect(painted[(2 * width + 10) * 4 + 3]).toBe(255); // opaque stays opaque
  });

  it("gives a new-layer fill soft alpha at the edge", () => {
    const coverage = computeFillCoverage(halfMask, width, region, 4)!;
    const pixels = createImageFromCoverage(width, height, coverage, { red: 9, green: 8, blue: 7, alpha: 255 });
    const alphaAt = (columnIndex: number) => pixels[(2 * width + columnIndex) * 4 + 3]!;
    expect(alphaAt(0)).toBe(255);
    expect(alphaAt(10)).toBeGreaterThan(0);
    expect(alphaAt(10)).toBeLessThan(255);
    expect(alphaAt(19)).toBe(0);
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
