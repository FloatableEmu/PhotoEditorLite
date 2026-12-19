/**
 * Draws text layers into RGBA pixels with Canvas2D, which uses the same
 * system fonts (DirectWrite in WebView2) as the rest of the UI. Layout comes
 * from document/text-layout.ts so caret placement and drawing always agree.
 */
import type { TextLayerContent, TextStyle } from "../document/document-model";
import type { Rect } from "../document/geometry";
import {
  computeTextRasterRect,
  layoutText,
  type FontVerticalMetrics,
  type MeasureTextWidth,
  type TextLayout,
} from "../document/text-layout";

/** Generic family used when the chosen font is missing. */
const FALLBACK_FONT_FAMILY = "sans-serif";

/** A measuring context for one style, reused for layout, caret and hit testing. */
export interface TextMeasurer {
  readonly measureWidth: MeasureTextWidth;
  readonly metrics: FontVerticalMetrics;
}

/** The result of drawing a text layer. */
export interface RasterizedText {
  /** Straight-alpha RGBA, rows top to bottom, rasterRect.width × rasterRect.height. */
  readonly pixels: Uint8Array;
  /** Where the pixels sit in text space. */
  readonly rasterRect: Rect;
  readonly layout: TextLayout;
}

let sharedMeasureContext: CanvasRenderingContext2D | null = null;

/**
 * Builds the CSS font shorthand for a style.
 * @param style - Text style.
 * @returns E.g. 'italic bold 48px "Segoe UI", sans-serif'.
 */
export function buildCssFont(style: TextStyle): string {
  const quotedFamily = `"${style.fontFamily.replace(/["\\]/g, "")}"`;
  return `${style.italic ? "italic " : ""}${style.bold ? "bold " : ""}${style.fontSizePx}px ${quotedFamily}, ${FALLBACK_FONT_FAMILY}`;
}

/**
 * @param style - Text style.
 * @returns Width measuring and vertical metrics for that style.
 */
export function createTextMeasurer(style: TextStyle): TextMeasurer {
  const context = getMeasureContext();
  const font = buildCssFont(style);
  context.font = font;
  const sample = context.measureText("Hg");
  const metrics: FontVerticalMetrics = {
    ascent: sample.fontBoundingBoxAscent || style.fontSizePx * 0.8,
    descent: sample.fontBoundingBoxDescent || style.fontSizePx * 0.2,
  };
  const widthCache = new Map<string, number>();
  const measureWidth: MeasureTextWidth = (text) => {
    const cached = widthCache.get(text);
    if (cached !== undefined) {
      return cached;
    }
    // Other measurers may have changed the shared context's font.
    context.font = font;
    const width = context.measureText(text).width;
    widthCache.set(text, width);
    return width;
  };
  return { measureWidth, metrics };
}

/**
 * Lays out a text layer's content with its style.
 * @param content - Text, style and box width.
 * @param measurer - Measurer for content.style.
 * @returns The layout.
 */
export function layoutTextContent(content: Pick<TextLayerContent, "text" | "style" | "boxWidth">, measurer: TextMeasurer): TextLayout {
  return layoutText(
    { text: content.text, alignment: content.style.alignment, boxWidth: content.boxWidth, fontSizePx: content.style.fontSizePx },
    measurer.measureWidth,
    measurer.metrics,
  );
}

/**
 * Draws text into RGBA pixels.
 * @param content - Text, style and box width (rasterRect is computed here).
 * @param maxTextureSize - Largest side the GPU accepts.
 * @returns The pixels, where they sit in text space, and the layout.
 * @throws If the text would be larger than the GPU allows.
 */
export function rasterizeText(content: Pick<TextLayerContent, "text" | "style" | "boxWidth">, maxTextureSize: number): RasterizedText {
  const measurer = createTextMeasurer(content.style);
  const layout = layoutTextContent(content, measurer);
  const rasterRect = computeTextRasterRect(layout.layoutBox, content.style.fontSizePx);
  if (rasterRect.width > maxTextureSize || rasterRect.height > maxTextureSize) {
    throw new Error(`the text (${rasterRect.width} × ${rasterRect.height} px) is larger than the GPU limit of ${maxTextureSize}px`);
  }
  const canvas = new OffscreenCanvas(rasterRect.width, rasterRect.height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("Canvas2D is not available");
  }
  context.font = buildCssFont(content.style);
  context.textBaseline = "alphabetic";
  const { red, green, blue, alpha } = content.style.color;
  context.fillStyle = `rgba(${red}, ${green}, ${blue}, ${alpha / 255})`;
  for (const line of layout.lines) {
    if (line.text !== "") {
      context.fillText(line.text, line.x - rasterRect.x, line.baseline - rasterRect.y);
    }
  }
  // getImageData returns straight (non-premultiplied) alpha, as the renderer expects.
  const imageData = context.getImageData(0, 0, rasterRect.width, rasterRect.height);
  return { pixels: new Uint8Array(imageData.data.buffer), rasterRect, layout };
}

/** @returns A small 2D context used only for measuring. */
function getMeasureContext(): CanvasRenderingContext2D {
  if (!sharedMeasureContext) {
    const context = window.document.createElement("canvas").getContext("2d");
    if (!context) {
      throw new Error("Canvas2D is not available");
    }
    sharedMeasureContext = context;
  }
  return sharedMeasureContext;
}
