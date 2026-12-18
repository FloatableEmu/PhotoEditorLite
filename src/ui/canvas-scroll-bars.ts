/**
 * Horizontal and vertical scroll bars for the canvas viewport. The view is a
 * transform (not DOM scrolling), so the bars are drawn from the view: the
 * scrollable range is the document plus half a viewport of margin on every
 * side (so any edge can be brought to the middle), widened to include
 * wherever the view currently is.
 */
import type { ViewTransform } from "../render/view-transform";

/** Shortest thumb, in CSS pixels, so it stays grabbable when zoomed far in. */
const MIN_THUMB_LENGTH = 24;
/** A press on the track (not the thumb) moves this share of the visible length. */
const TRACK_PAGE_FRACTION = 0.9;

/** One axis of a scroll bar, in document units and track pixels. */
export interface ScrollAxisGeometry {
  /** First document coordinate of the scrollable range. */
  readonly contentStart: number;
  /** Length of the scrollable range, in document units. */
  readonly contentLength: number;
  /** First visible document coordinate. */
  readonly visibleStart: number;
  /** Visible length in document units. */
  readonly visibleLength: number;
  /** Thumb position along the track, in CSS pixels. */
  readonly thumbStart: number;
  /** Thumb length, in CSS pixels. */
  readonly thumbLength: number;
  /** Document units moved per CSS pixel of thumb drag. */
  readonly documentUnitsPerTrackPixel: number;
}

/**
 * Computes one axis of a scroll bar from the view.
 * @param viewOffset - Screen position of the document origin on this axis (view.offsetX or offsetY).
 * @param zoom - View zoom.
 * @param viewportLength - Viewport length on this axis, in CSS pixels.
 * @param documentLength - Document length on this axis, in document pixels.
 * @param trackLength - Scroll track length, in CSS pixels.
 * @returns Thumb placement and the drag ratio.
 */
export function computeScrollAxis(
  viewOffset: number,
  zoom: number,
  viewportLength: number,
  documentLength: number,
  trackLength: number,
): ScrollAxisGeometry {
  const visibleStart = -viewOffset / zoom;
  const visibleLength = viewportLength / zoom;
  const margin = visibleLength / 2;
  const contentStart = Math.min(-margin, visibleStart);
  const contentEnd = Math.max(documentLength + margin, visibleStart + visibleLength);
  const contentLength = contentEnd - contentStart;
  const thumbLength = Math.min(trackLength, Math.max(MIN_THUMB_LENGTH, (trackLength * visibleLength) / contentLength));
  const scrollableDocumentLength = contentLength - visibleLength;
  const thumbTravel = trackLength - thumbLength;
  const thumbStart = scrollableDocumentLength > 0 && thumbTravel > 0 ? ((visibleStart - contentStart) / scrollableDocumentLength) * thumbTravel : 0;
  const documentUnitsPerTrackPixel = thumbTravel > 0 ? scrollableDocumentLength / thumbTravel : 0;
  return { contentStart, contentLength, visibleStart, visibleLength, thumbStart, thumbLength, documentUnitsPerTrackPixel };
}

/** What the scroll bars need from the viewport. */
export interface ScrollableViewport {
  getView(): ViewTransform;
  getViewportSize(): { width: number; height: number };
  setViewOffset(offsetX: number, offsetY: number): void;
  onViewChanged(listener: () => void): void;
}

type ScrollAxisName = "horizontal" | "vertical";

/** A thumb drag in progress; the geometry is frozen at the press so the drag maps linearly. */
interface ThumbDrag {
  readonly pointerId: number;
  readonly startPointer: number;
  readonly startGeometry: ScrollAxisGeometry;
}

export class CanvasScrollBars {
  private readonly thumbDrags = new Map<ScrollAxisName, ThumbDrag>();

  /**
   * @param viewport - The viewport to read and pan.
   * @param bars - The two bar elements, each holding one .canvas-scroll-thumb.
   * @param getDocumentSize - Current document size in pixels.
   */
  constructor(
    private readonly viewport: ScrollableViewport,
    private readonly bars: Readonly<Record<ScrollAxisName, HTMLElement>>,
    private readonly getDocumentSize: () => { width: number; height: number },
  ) {
    this.attachBarHandlers("horizontal");
    this.attachBarHandlers("vertical");
    viewport.onViewChanged(() => this.update());
    this.update();
  }

  /** Redraws both thumbs from the current view (also call after the document size changes). */
  update(): void {
    for (const axis of ["horizontal", "vertical"] as const) {
      const geometry = this.measureAxis(axis);
      const thumb = this.requireThumb(axis);
      if (axis === "horizontal") {
        thumb.style.left = `${geometry.thumbStart}px`;
        thumb.style.width = `${geometry.thumbLength}px`;
      } else {
        thumb.style.top = `${geometry.thumbStart}px`;
        thumb.style.height = `${geometry.thumbLength}px`;
      }
    }
  }

  /** @returns The axis geometry for the current view and track size. */
  private measureAxis(axis: ScrollAxisName): ScrollAxisGeometry {
    const view = this.viewport.getView();
    const viewportSize = this.viewport.getViewportSize();
    const documentSize = this.getDocumentSize();
    const trackBounds = this.bars[axis].getBoundingClientRect();
    return axis === "horizontal"
      ? computeScrollAxis(view.offsetX, view.zoom, viewportSize.width, documentSize.width, trackBounds.width)
      : computeScrollAxis(view.offsetY, view.zoom, viewportSize.height, documentSize.height, trackBounds.height);
  }

  /**
   * Thumb drag pans continuously; a press on the track pages toward the press.
   * Every pointer event is stopped here so the canvas tools never see it.
   */
  private attachBarHandlers(axis: ScrollAxisName): void {
    const bar = this.bars[axis];
    const thumb = this.requireThumb(axis);
    const readPointer = (event: PointerEvent): number => (axis === "horizontal" ? event.clientX : event.clientY);
    bar.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      const geometry = this.measureAxis(axis);
      if (event.target === thumb) {
        this.thumbDrags.set(axis, { pointerId: event.pointerId, startPointer: readPointer(event), startGeometry: geometry });
        bar.setPointerCapture(event.pointerId);
        bar.classList.add("dragging");
        return;
      }
      const trackBounds = bar.getBoundingClientRect();
      const pressAlongTrack = readPointer(event) - (axis === "horizontal" ? trackBounds.left : trackBounds.top);
      const pageDirection = pressAlongTrack < geometry.thumbStart ? -1 : 1;
      this.scrollTo(axis, geometry.visibleStart + pageDirection * geometry.visibleLength * TRACK_PAGE_FRACTION);
    });
    bar.addEventListener("pointermove", (event) => {
      event.stopPropagation();
      const drag = this.thumbDrags.get(axis);
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      const geometry = drag.startGeometry;
      const pointerDelta = readPointer(event) - drag.startPointer;
      const unclampedStart = geometry.visibleStart + pointerDelta * geometry.documentUnitsPerTrackPixel;
      const lastStart = geometry.contentStart + geometry.contentLength - geometry.visibleLength;
      this.scrollTo(axis, Math.min(lastStart, Math.max(geometry.contentStart, unclampedStart)));
    });
    const finishDrag = (event: PointerEvent): void => {
      event.stopPropagation();
      if (this.thumbDrags.get(axis)?.pointerId === event.pointerId) {
        this.thumbDrags.delete(axis);
        bar.releasePointerCapture(event.pointerId);
        bar.classList.remove("dragging");
      }
    };
    bar.addEventListener("pointerup", finishDrag);
    bar.addEventListener("pointercancel", finishDrag);
  }

  /**
   * Pans so the first visible document coordinate on one axis is visibleStart.
   * @param axis - Axis to move.
   * @param visibleStart - Document coordinate to show at the viewport's left or top edge.
   */
  private scrollTo(axis: ScrollAxisName, visibleStart: number): void {
    const view = this.viewport.getView();
    const offset = -visibleStart * view.zoom;
    if (axis === "horizontal") {
      this.viewport.setViewOffset(offset, view.offsetY);
    } else {
      this.viewport.setViewOffset(view.offsetX, offset);
    }
  }

  /** @returns The bar's thumb element. */
  private requireThumb(axis: ScrollAxisName): HTMLElement {
    const thumb = this.bars[axis].querySelector<HTMLElement>(".canvas-scroll-thumb");
    if (!thumb) {
      throw new Error(`The ${axis} scroll bar has no .canvas-scroll-thumb`);
    }
    return thumb;
  }
}
