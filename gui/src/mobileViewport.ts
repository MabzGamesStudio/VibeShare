// The phone-width breakpoint shared by the oversized mobile inputs (mobileInputs.css)
// and the autofocus guard. autoFocus is helpful on desktop but on a phone it can pull
// the page to the field before the person has chosen it. A field the person taps still
// focuses normally; the CSS rule keeps it at 16px so iOS Safari does not zoom or
// scroll the page.
export const MOBILE_VIEWPORT_MAX_WIDTH = 820;
export const MOBILE_VIEWPORT_QUERY = `(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`;

/** The query's width check, kept pure so it can be tested without a browser. */
export function isMobileWidth(width: number): boolean {
  return Number.isFinite(width) && width <= MOBILE_VIEWPORT_MAX_WIDTH;
}

/** True while the browser is in the app's phone-width layout. */
export function isMobileViewport(): boolean {
  const view = (globalThis as {
    window?: {
      matchMedia?: (query: string) => { matches?: boolean };
      innerWidth?: number;
    };
  }).window;
  if (typeof view?.matchMedia === 'function') {
    const matches = view.matchMedia(MOBILE_VIEWPORT_QUERY).matches;
    if (typeof matches === 'boolean') return matches;
  }
  return typeof view?.innerWidth === 'number' && isMobileWidth(view.innerWidth);
}
