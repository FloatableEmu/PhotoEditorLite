/**
 * Pure text layout for text layers: line breaking, alignment, caret
 * positions and hit testing, all in text space (see TextLayerContent).
 *
 * Measuring glyphs needs a font engine, so callers pass a `measureWidth`
 * function (Canvas2D's measureText in the app, a fixed-width stub in tests).
 * Everything here is deterministic given that function.
 */
import type { Point, Rect } from "./geometry";
import type { TextAlignment } from "./document-model";

/** Width of a run of text in text-space pixels, in the layer's font. */
export type MeasureTextWidth = (text: string) => number;

/** Vertical font metrics in text-space pixels. */
export interface FontVerticalMetrics {
  /** Distance from the top of a line to its baseline. */
  readonly ascent: number;
  /** Distance from the baseline to the bottom of a line. */
  readonly descent: number;
}

/** What the layout needs to know. */
export interface TextLayoutInput {
  readonly text: string;
  readonly alignment: TextAlignment;
  /** Null for point text; otherwise lines wrap to this width. */
  readonly boxWidth: number | null;
  readonly fontSizePx: number;
}

/** One laid-out line. */
export interface TextLine {
  /** The characters drawn on this line (without the line break). */
  readonly text: string;
  /** Index in the full text of this line's first character. */
  readonly startIndex: number;
  /** Left edge of the line's text, in text space. */
  readonly x: number;
  /** Top of the line, in text space. */
  readonly top: number;
  /** Baseline, in text space. */
  readonly baseline: number;
  /** Drawn width (spaces left at a wrap point are not counted). */
  readonly width: number;
}

/** The result of laying out a text layer. */
export interface TextLayout {
  readonly lines: readonly TextLine[];
  /** Height of one line, top to top. */
  readonly lineHeight: number;
  /** The area the lines occupy (the box for box text), in text space. */
  readonly layoutBox: Rect;
}

/** Line height as a multiple of the font size (CSS "normal" is about 1.2). */
export const LINE_HEIGHT_FACTOR = 1.2;

/**
 * Lays out text into lines. Point text breaks only at "\n"; box text also
 * wraps at word boundaries, and breaks a word that is wider than the box.
 * The anchor (0, 0) is the top of the first line; for point text it is the
 * left end, centre or right end depending on the alignment, so the text
 * grows away from the clicked point as it does in Photoshop.
 * @param input - Text, alignment, box width and font size.
 * @param measureWidth - Measures a run of text in the layer's font.
 * @param metrics - Font ascent and descent.
 * @returns Lines and the layout box.
 */
export function layoutText(input: TextLayoutInput, measureWidth: MeasureTextWidth, metrics: FontVerticalMetrics): TextLayout {
  const lineHeight = Math.max(input.fontSizePx * LINE_HEIGHT_FACTOR, metrics.ascent + metrics.descent);
  // Centre the glyphs vertically in the line box, as CSS does.
  const halfLeading = (lineHeight - metrics.ascent - metrics.descent) / 2;
  const lineRuns = breakIntoLineRuns(input.text, input.boxWidth, measureWidth);
  // Spaces left at a wrap point are not drawn and must not shift the line off centre.
  const measureAlignedWidth = (run: { text: string; startIndex: number }, lineIndex: number): number =>
    measureWidth(lineRuns[lineIndex + 1] && isWrapPoint(run, lineRuns[lineIndex + 1]!) ? run.text.trimEnd() : run.text);
  const widestLine = Math.max(0, ...lineRuns.map(measureAlignedWidth));
  const boxWidth = input.boxWidth ?? widestLine;
  const boxLeft = input.boxWidth === null ? computePointTextLeft(input.alignment, widestLine) : 0;
  const lines = lineRuns.map((run, lineIndex): TextLine => {
    const width = measureAlignedWidth(run, lineIndex);
    const top = lineIndex * lineHeight;
    return {
      text: run.text,
      startIndex: run.startIndex,
      x: boxLeft + computeAlignmentOffset(input.alignment, boxWidth, width),
      top,
      baseline: top + halfLeading + metrics.ascent,
      width,
    };
  });
  return { lines, lineHeight, layoutBox: { x: boxLeft, y: 0, width: boxWidth, height: lines.length * lineHeight } };
}

/** @returns True when the next line continues the same paragraph (a wrap, not a line break). */
function isWrapPoint(line: { text: string; startIndex: number }, nextLine: { startIndex: number }): boolean {
  return nextLine.startIndex === line.startIndex + line.text.length;
}

/**
 * Splits text into the runs drawn on each line.
 * @param text - Full text.
 * @param boxWidth - Wrap width, or null for no wrapping.
 * @param measureWidth - Measures a run of text.
 * @returns Each line's text and its start index in the full text.
 */
function breakIntoLineRuns(text: string, boxWidth: number | null, measureWidth: MeasureTextWidth): { text: string; startIndex: number }[] {
  const lineRuns: { text: string; startIndex: number }[] = [];
  let paragraphStart = 0;
  for (const paragraph of text.split("\n")) {
    if (boxWidth === null) {
      lineRuns.push({ text: paragraph, startIndex: paragraphStart });
    } else {
      for (const run of wrapParagraph(paragraph, boxWidth, measureWidth)) {
        lineRuns.push({ text: run.text, startIndex: paragraphStart + run.startIndex });
      }
    }
    paragraphStart += paragraph.length + 1;
  }
  return lineRuns;
}

/**
 * Greedy word wrap of one paragraph. Spaces stay at the end of the line they
 * follow (so caret indices stay continuous) but do not push a line past the
 * box. A single word wider than the box is broken between characters.
 * @param paragraph - Text without line breaks.
 * @param boxWidth - Wrap width.
 * @param measureWidth - Measures a run of text.
 * @returns At least one run (an empty paragraph is one empty line).
 */
export function wrapParagraph(paragraph: string, boxWidth: number, measureWidth: MeasureTextWidth): { text: string; startIndex: number }[] {
  const runs: { text: string; startIndex: number }[] = [];
  // Words with their trailing spaces: "the ", "quick ", "fox".
  const pieces = paragraph.match(/\S+\s*|\s+/g) ?? [];
  let lineText = "";
  let lineStart = 0;
  let pieceStart = 0;
  for (const piece of pieces) {
    const candidate = lineText + piece;
    if (lineText !== "" && measureWidth(candidate.trimEnd()) > boxWidth) {
      runs.push({ text: lineText, startIndex: lineStart });
      lineText = "";
      lineStart = pieceStart;
    }
    if (lineText === "" && measureWidth(piece.trimEnd()) > boxWidth) {
      // A word wider than the box: break it between characters.
      const brokenRuns = breakLongWord(piece, boxWidth, measureWidth);
      for (const brokenRun of brokenRuns.slice(0, -1)) {
        runs.push({ text: brokenRun.text, startIndex: pieceStart + brokenRun.startIndex });
      }
      const lastRun = brokenRuns[brokenRuns.length - 1]!;
      lineText = lastRun.text;
      lineStart = pieceStart + lastRun.startIndex;
    } else {
      lineText += piece;
    }
    pieceStart += piece.length;
  }
  runs.push({ text: lineText, startIndex: lineStart });
  return runs;
}

/**
 * Breaks one word into runs that each fit the box (at least one character each).
 * @returns Runs with start indices relative to the word.
 */
function breakLongWord(word: string, boxWidth: number, measureWidth: MeasureTextWidth): { text: string; startIndex: number }[] {
  const runs: { text: string; startIndex: number }[] = [];
  const characters = Array.from(word);
  let runText = "";
  let runStart = 0;
  let characterOffset = 0;
  for (const character of characters) {
    if (runText !== "" && character.trim() !== "" && measureWidth(runText + character) > boxWidth) {
      runs.push({ text: runText, startIndex: runStart });
      runText = "";
      runStart = characterOffset;
    }
    runText += character;
    characterOffset += character.length;
  }
  runs.push({ text: runText, startIndex: runStart });
  return runs;
}

/** @returns Left edge of point text relative to its anchor. */
function computePointTextLeft(alignment: TextAlignment, widestLine: number): number {
  if (alignment === "center") {
    return -widestLine / 2;
  }
  return alignment === "right" ? -widestLine : 0;
}

/** @returns How far a line starts from the left of the box. */
function computeAlignmentOffset(alignment: TextAlignment, boxWidth: number, lineWidth: number): number {
  if (alignment === "center") {
    return (boxWidth - lineWidth) / 2;
  }
  return alignment === "right" ? boxWidth - lineWidth : 0;
}

/**
 * @param layout - Laid-out text.
 * @param textIndex - Caret index in the full text (0..text.length).
 * @returns The line holding the caret. A caret at a wrap point belongs to the next line.
 */
export function findLineIndexForCaret(layout: TextLayout, textIndex: number): number {
  for (let lineIndex = layout.lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
    if (textIndex >= layout.lines[lineIndex]!.startIndex) {
      return lineIndex;
    }
  }
  return 0;
}

/**
 * Where the caret is drawn for a text index.
 * @param layout - Laid-out text.
 * @param textIndex - Caret index in the full text.
 * @param measureWidth - Measures a run of text.
 * @returns The caret's x and its line's top and bottom, in text space.
 */
export function computeCaretPosition(layout: TextLayout, textIndex: number, measureWidth: MeasureTextWidth): { x: number; top: number; bottom: number } {
  const line = layout.lines[findLineIndexForCaret(layout, textIndex)]!;
  const column = Math.min(Math.max(0, textIndex - line.startIndex), line.text.length);
  return { x: line.x + measureWidth(line.text.slice(0, column)), top: line.top, bottom: line.top + layout.lineHeight };
}

/**
 * Finds the caret index nearest to a point (click to place the caret).
 * @param layout - Laid-out text.
 * @param textPoint - Point in text space.
 * @param measureWidth - Measures a run of text.
 * @returns Index in the full text.
 */
export function findCaretIndexAtPoint(layout: TextLayout, textPoint: Point, measureWidth: MeasureTextWidth): number {
  const lineIndex = Math.min(layout.lines.length - 1, Math.max(0, Math.floor(textPoint.y / layout.lineHeight)));
  const line = layout.lines[lineIndex]!;
  // Trailing spaces at a wrap point sit past the box edge: a click there lands before the wrap.
  const nextLine = layout.lines[lineIndex + 1];
  const lastColumn = nextLine && nextLine.startIndex === line.startIndex + line.text.length ? line.text.trimEnd().length : line.text.length;
  let bestColumn = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let column = 0; column <= lastColumn; column += 1) {
    const distance = Math.abs(line.x + measureWidth(line.text.slice(0, column)) - textPoint.x);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestColumn = column;
    }
  }
  return line.startIndex + bestColumn;
}

/**
 * Rectangles covering a selected range of text, one per line it touches.
 * @param layout - Laid-out text.
 * @param selectionStart - First selected index.
 * @param selectionEnd - Index after the last selected character.
 * @param measureWidth - Measures a run of text.
 * @returns Highlight rectangles in text space (empty for a collapsed selection).
 */
export function computeSelectionRects(layout: TextLayout, selectionStart: number, selectionEnd: number, measureWidth: MeasureTextWidth): Rect[] {
  if (selectionEnd <= selectionStart) {
    return [];
  }
  const rects: Rect[] = [];
  for (const line of layout.lines) {
    const lineEnd = line.startIndex + line.text.length;
    const fromColumn = Math.max(selectionStart, line.startIndex) - line.startIndex;
    const toColumn = Math.min(selectionEnd, lineEnd) - line.startIndex;
    // A selected line break shows as a small mark at the end of its line.
    const coversLineBreak = selectionEnd > lineEnd && selectionStart <= lineEnd;
    if (toColumn < fromColumn || (toColumn === fromColumn && !coversLineBreak)) {
      continue;
    }
    const left = line.x + measureWidth(line.text.slice(0, fromColumn));
    const right = line.x + measureWidth(line.text.slice(0, toColumn)) + (coversLineBreak ? layout.lineHeight * 0.25 : 0);
    rects.push({ x: left, y: line.top, width: right - left, height: layout.lineHeight });
  }
  return rects;
}

/**
 * The area a text layer's pixels cover: the layout box plus a margin for
 * italics, accents and descenders that reach past the line box, rounded out
 * to whole pixels so the anchor keeps its exact place.
 * @param layoutBox - The layout box in text space.
 * @param fontSizePx - Font size, which sets the margin.
 * @returns The raster rectangle in text space (at least 1 × 1).
 */
export function computeTextRasterRect(layoutBox: Rect, fontSizePx: number): Rect {
  const margin = computeTextRasterMargin(fontSizePx);
  const left = Math.floor(layoutBox.x) - margin;
  const top = Math.floor(layoutBox.y) - margin;
  const right = Math.ceil(layoutBox.x + layoutBox.width) + margin;
  const bottom = Math.ceil(layoutBox.y + layoutBox.height) + margin;
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/**
 * @param fontSizePx - Font size.
 * @returns The margin computeTextRasterRect adds around the layout box (whole pixels).
 */
export function computeTextRasterMargin(fontSizePx: number): number {
  return Math.ceil(fontSizePx * 0.35) + 1;
}
