// site-progress.ts — pure scroll math for the persistent lesson progress bar.
//
// The bar's reading line is the only place that needs document geometry, so
// the numeric edge cases (clamping, short pages, unusable metrics) live here
// instead of in the mount wiring.

export interface ScrollMetrics {
  /** Pixels scrolled from the document top. */
  scrollTop: number;
  /** Full document height, including the viewport. */
  scrollHeight: number;
  /** Visible viewport height. */
  viewportHeight: number;
}

/** Reading fraction through the document: 0 at the top, 1 at the bottom.
 *  A page that cannot scroll counts as fully read, as do missing or
 *  non-finite metrics (a browser without layout). */
export function readingProgress(metrics: ScrollMetrics): number {
  const { scrollTop, scrollHeight, viewportHeight } = metrics;
  if (!Number.isFinite(scrollTop)
    || !Number.isFinite(scrollHeight)
    || !Number.isFinite(viewportHeight)) {
    return 1;
  }
  const scrollable = scrollHeight - viewportHeight;
  if (scrollable <= 0) return 1;
  if (scrollTop <= 0) return 0;
  if (scrollTop >= scrollable) return 1;
  return scrollTop / scrollable;
}
