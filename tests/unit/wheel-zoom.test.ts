import { describe, expect, it } from "vitest";
import { computeWheelZoomFactor } from "../../src/ui/viewport-controller";

describe("computeWheelZoomFactor", () => {
  it("scales the step by the sensitivity", () => {
    expect(computeWheelZoomFactor(-100, 2)).toBeCloseTo(1.15 ** 2, 6);
    expect(computeWheelZoomFactor(-100, 0.5)).toBeCloseTo(Math.sqrt(1.15), 6);
  });

  it("gives one 1.15 step for a standard mouse notch", () => {
    expect(computeWheelZoomFactor(-100)).toBeCloseTo(1.15, 6);
    expect(computeWheelZoomFactor(100)).toBeCloseTo(1 / 1.15, 6);
  });

  it("gives a small change for a small pinch delta", () => {
    const pinchFactor = computeWheelZoomFactor(-4);
    expect(pinchFactor).toBeGreaterThan(1);
    expect(pinchFactor).toBeLessThan(1.01);
  });

  it("caps a huge delta at 2x either way", () => {
    expect(computeWheelZoomFactor(-100000)).toBe(2);
    expect(computeWheelZoomFactor(100000)).toBe(0.5);
  });
});
