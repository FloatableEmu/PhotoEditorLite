import { describe, expect, it } from "vitest";
import { computeScrollAxis } from "../../src/ui/canvas-scroll-bars";

describe("computeScrollAxis", () => {
  it("centres the thumb when the document is centred", () => {
    // 100 px document at 100% in a 400 px viewport, centred: offset 150.
    const geometry = computeScrollAxis(150, 1, 400, 100, 400);
    // Range: -200 .. 300 (half a viewport of margin), visible -150 .. 250.
    expect(geometry.contentStart).toBe(-200);
    expect(geometry.contentLength).toBe(500);
    expect(geometry.thumbLength).toBeCloseTo(320);
    expect(geometry.thumbStart).toBeCloseTo(40);
  });

  it("reaches the track end when the document's right edge is at the viewport centre", () => {
    const geometry = computeScrollAxis(-1800, 1, 400, 2000, 400);
    expect(geometry.thumbStart + geometry.thumbLength).toBeCloseTo(400);
  });

  it("widens the range to include a view panned past the margin", () => {
    const geometry = computeScrollAxis(5000, 1, 400, 100, 400);
    expect(geometry.contentStart).toBe(-5000);
    expect(geometry.thumbStart).toBe(0);
  });

  it("keeps the thumb grabbable when zoomed far in", () => {
    const geometry = computeScrollAxis(0, 64, 400, 10000, 400);
    expect(geometry.thumbLength).toBe(24);
  });

  it("maps a full thumb travel to the full scrollable range", () => {
    const geometry = computeScrollAxis(150, 1, 400, 100, 400);
    const thumbTravel = 400 - geometry.thumbLength;
    expect(thumbTravel * geometry.documentUnitsPerTrackPixel).toBeCloseTo(geometry.contentLength - geometry.visibleLength);
  });
});
