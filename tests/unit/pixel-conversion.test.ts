import { describe, expect, it } from "vitest";
import { convertPremultipliedFloatToStraightBytes } from "../../src/render/pixel-conversion";

describe("premultiplied float to straight bytes", () => {
  it("recovers every straight colour for every alpha exactly", () => {
    const pixelCount = 256 * 256;
    const premultiplied = new Float32Array(pixelCount * 4);
    for (let alphaByte = 0; alphaByte < 256; alphaByte += 1) {
      for (let colourByte = 0; colourByte < 256; colourByte += 1) {
        const index = (alphaByte * 256 + colourByte) * 4;
        const alpha = alphaByte / 255;
        premultiplied[index] = (colourByte / 255) * alpha;
        premultiplied[index + 1] = (colourByte / 255) * alpha;
        premultiplied[index + 2] = (colourByte / 255) * alpha;
        premultiplied[index + 3] = alpha;
      }
    }
    const straight = new Uint8Array(pixelCount * 4);
    convertPremultipliedFloatToStraightBytes(premultiplied, straight, 0, pixelCount);
    for (let alphaByte = 1; alphaByte < 256; alphaByte += 1) {
      for (let colourByte = 0; colourByte < 256; colourByte += 1) {
        const index = (alphaByte * 256 + colourByte) * 4;
        expect(straight[index]).toBe(colourByte);
        expect(straight[index + 3]).toBe(alphaByte);
      }
    }
  });

  it("zeroes the colour of fully transparent pixels", () => {
    const straight = new Uint8Array(4).fill(9);
    convertPremultipliedFloatToStraightBytes(new Float32Array([0.5, 0.5, 0.5, 0]), straight, 0, 1);
    expect([...straight]).toEqual([0, 0, 0, 0]);
  });
});
