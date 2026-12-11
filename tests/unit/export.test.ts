import { describe, expect, it } from "vitest";
import { flattenOntoBackground } from "../../src/export/jpeg-export";
import {
  buildSvgDocument,
  computeAffineImageTransform,
  copyPixelRegion,
  encodeBase64,
  escapeXmlAttribute,
} from "../../src/export/svg-export";

describe("JPG flattening", () => {
  it("composites straight alpha over the background colour", () => {
    const pixels = new Uint8Array([255, 0, 0, 255, 0, 0, 255, 0, 255, 0, 0, 128]);
    const flattened = flattenOntoBackground(pixels, { red: 255, green: 255, blue: 255, alpha: 255 });
    expect([...flattened]).toEqual([255, 0, 0, 255, 255, 255, 255, 255, 255, 127, 127, 255]);
  });
});

describe("SVG layer transforms", () => {
  it("maps an untransformed layer with a plain offset", () => {
    const quad = [{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 70 }, { x: 10, y: 70 }] as const;
    expect(computeAffineImageTransform(quad, 100, 50)).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 });
  });

  it("maps a rotated, scaled layer to a matrix", () => {
    // 90° clockwise, scaled 2x: TL at (100,0), x axis points down, y axis points left.
    const quad = [{ x: 100, y: 0 }, { x: 100, y: 20 }, { x: 80, y: 20 }, { x: 80, y: 0 }] as const;
    const matrix = computeAffineImageTransform(quad, 10, 10)!;
    expect(matrix.a).toBeCloseTo(0);
    expect(matrix.b).toBeCloseTo(2);
    expect(matrix.c).toBeCloseTo(-2);
    expect(matrix.d).toBeCloseTo(0);
    expect([matrix.e, matrix.f]).toEqual([100, 0]);
  });

  it("refuses a perspective quad", () => {
    const quad = [{ x: 0, y: 0 }, { x: 100, y: 10 }, { x: 100, y: 90 }, { x: 0, y: 100 }] as const;
    expect(computeAffineImageTransform(quad, 100, 100)).toBeNull();
  });
});

describe("SVG document", () => {
  it("writes one escaped Inkscape layer per entry, bottom to top", () => {
    const svgText = buildSvgDocument(64, 48, [
      { kind: "image", name: "base", opacity: 1, pngBytes: new Uint8Array([1, 2, 3]), pixelWidth: 64, pixelHeight: 48, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } },
      { kind: "image", name: 'a "b" <c> & d', opacity: 0.5, pngBytes: new Uint8Array([4]), pixelWidth: 2, pixelHeight: 2, transform: { a: 0, b: 1, c: -1, d: 0, e: 5, f: 6 } },
    ]);
    expect(svgText).toContain('width="64" height="48" viewBox="0 0 64 48"');
    expect(svgText.indexOf('inkscape:label="base"')).toBeLessThan(svgText.indexOf("inkscape:label=\"a &quot;b&quot; &lt;c&gt; &amp; d\""));
    expect(svgText).toContain('opacity="0.5"');
    expect(svgText).toContain('transform="matrix(0 1 -1 0 5 6)"');
    expect(svgText).toContain(`href="data:image/png;base64,${encodeBase64(new Uint8Array([1, 2, 3]))}"`);
    expect(svgText.match(/<image /g)).toHaveLength(2);
  });

  it("nests groups as Inkscape sub-layers and writes colour layers as canvas rectangles", () => {
    const svgText = buildSvgDocument(10, 20, [
      { kind: "color", name: "bg", opacity: 1, color: { red: 255, green: 0, blue: 16, alpha: 255 } },
      {
        kind: "group",
        name: "outer",
        opacity: 0.25,
        children: [
          { kind: "group", name: "inner", opacity: 1, children: [{ kind: "image", name: "pic", opacity: 1, pngBytes: new Uint8Array([9]), pixelWidth: 1, pixelHeight: 1, transform: { a: 1, b: 0, c: 0, d: 1, e: 3, f: 4 } }] },
        ],
      },
    ]);
    expect(svgText).toContain('<rect width="10" height="20" fill="#ff0010"/>');
    expect(svgText).toMatch(/<g id="layer-2" inkscape:groupmode="layer" inkscape:label="outer" opacity="0.25">\s*<g id="layer-3"[^>]*inkscape:label="inner">\s*<g id="layer-4"[^>]*inkscape:label="pic">\s*<image [^>]*transform="translate\(3 4\)"/);
    expect(svgText.match(/<\/g>/g)).toHaveLength(4);
  });

  it("escapes every XML-special character and drops control characters", () => {
    expect(escapeXmlAttribute(`<&>"'\u0001x`)).toBe("&lt;&amp;&gt;&quot;&apos;x");
  });

  it("base64-encodes large buffers without overflowing the stack", () => {
    const bytes = new Uint8Array(300_000).map((_, index) => index % 256);
    expect(Buffer.from(encodeBase64(bytes), "base64").equals(Buffer.from(bytes))).toBe(true);
  });

  it("copies a layer's crop window out of its pixels", () => {
    const pixels = new Uint8Array(4 * 3 * 4).map((_, index) => index);
    const region = copyPixelRegion(pixels, 4, { x: 1, y: 1, width: 2, height: 2 });
    expect([...region.subarray(0, 4)]).toEqual([20, 21, 22, 23]);
    expect([...region.subarray(8, 12)]).toEqual([36, 37, 38, 39]);
  });
});
