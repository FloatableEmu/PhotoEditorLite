import { describe, expect, it } from "vitest";
import {
  computeCaretPosition,
  computeSelectionRects,
  computeTextRasterRect,
  findCaretIndexAtPoint,
  layoutText,
  wrapParagraph,
} from "../../src/document/text-layout";

/** Every character is 10 px wide, so expected positions are easy to read. */
const measureFixedWidth = (text: string): number => text.length * 10;
const metrics = { ascent: 16, descent: 4 };

describe("wrapParagraph", () => {
  it("keeps whole words together and leaves spaces on the line they follow", () => {
    const runs = wrapParagraph("the quick fox", 95, measureFixedWidth);
    expect(runs).toEqual([
      { text: "the quick ", startIndex: 0 },
      { text: "fox", startIndex: 10 },
    ]);
  });

  it("breaks a word wider than the box between characters", () => {
    const runs = wrapParagraph("abcdefgh", 30, measureFixedWidth);
    expect(runs.map((run) => run.text)).toEqual(["abc", "def", "gh"]);
    expect(runs.map((run) => run.startIndex)).toEqual([0, 3, 6]);
  });

  it("gives an empty paragraph one empty line", () => {
    expect(wrapParagraph("", 50, measureFixedWidth)).toEqual([{ text: "", startIndex: 0 }]);
  });
});

describe("layoutText", () => {
  it("breaks point text only at line breaks and grows right from the anchor when left aligned", () => {
    const layout = layoutText({ text: "ab\ncdef", alignment: "left", boxWidth: null, fontSizePx: 20 }, measureFixedWidth, metrics);
    expect(layout.lines.map((line) => [line.text, line.startIndex, line.x])).toEqual([
      ["ab", 0, 0],
      ["cdef", 3, 0],
    ]);
    expect(layout.lineHeight).toBe(24);
    expect(layout.layoutBox).toEqual({ x: 0, y: 0, width: 40, height: 48 });
  });

  it("centres point text on the anchor", () => {
    const layout = layoutText({ text: "ab\ncdef", alignment: "center", boxWidth: null, fontSizePx: 20 }, measureFixedWidth, metrics);
    expect(layout.layoutBox.x).toBe(-20);
    expect(layout.lines.map((line) => line.x)).toEqual([-10, -20]);
  });

  it("ends right-aligned point text at the anchor", () => {
    const layout = layoutText({ text: "ab", alignment: "right", boxWidth: null, fontSizePx: 20 }, measureFixedWidth, metrics);
    expect(layout.lines[0]!.x).toBe(-20);
  });

  it("wraps box text and aligns each line inside the box", () => {
    const layout = layoutText({ text: "one two", alignment: "right", boxWidth: 50, fontSizePx: 20 }, measureFixedWidth, metrics);
    expect(layout.lines.map((line) => line.text)).toEqual(["one ", "two"]);
    expect(layout.lines[1]!.x).toBe(20);
    expect(layout.layoutBox).toEqual({ x: 0, y: 0, width: 50, height: 48 });
  });
});

describe("caret and selection", () => {
  const layout = layoutText({ text: "ab\ncdef", alignment: "left", boxWidth: null, fontSizePx: 20 }, measureFixedWidth, metrics);

  it("places the caret after the characters before it, on the right line", () => {
    expect(computeCaretPosition(layout, 1, measureFixedWidth)).toEqual({ x: 10, top: 0, bottom: 24 });
    expect(computeCaretPosition(layout, 5, measureFixedWidth)).toEqual({ x: 20, top: 24, bottom: 48 });
  });

  it("finds the nearest caret index for a click", () => {
    expect(findCaretIndexAtPoint(layout, { x: 14, y: 30 }, measureFixedWidth)).toBe(4);
    expect(findCaretIndexAtPoint(layout, { x: 500, y: 5 }, measureFixedWidth)).toBe(2);
  });

  it("highlights a selection across a line break", () => {
    expect(computeSelectionRects(layout, 1, 5, measureFixedWidth)).toEqual([
      { x: 10, y: 0, width: 16, height: 24 },
      { x: 0, y: 24, width: 20, height: 24 },
    ]);
  });
});

describe("computeTextRasterRect", () => {
  it("adds a margin and rounds out to whole pixels", () => {
    expect(computeTextRasterRect({ x: -10.5, y: 0, width: 40, height: 24 }, 20)).toEqual({ x: -19, y: -8, width: 57, height: 40 });
  });
});

describe("centred box text", () => {
  it("ignores the space left at a wrap point when centring", () => {
    const layout = layoutText({ text: "ab cd", alignment: "center", boxWidth: 40, fontSizePx: 20 }, measureFixedWidth, metrics);
    expect(layout.lines.map((line) => [line.text, line.x])).toEqual([
      ["ab ", 10],
      ["cd", 10],
    ]);
  });
});
