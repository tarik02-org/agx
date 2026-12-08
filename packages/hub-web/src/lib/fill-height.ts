import { useLayoutEffect, useRef } from "react";

/**
 * A ref for an element that fills the window's height from where it starts down to `bottom` pixels above the
 * window's edge, never shorter than `min`; it follows window resizes and whatever above it moves it. Nothing while not
 * `enabled`.
 */
export function useFillHeight<Element extends HTMLElement>({ bottom = 24, min = 448, enabled = true } = {}) {
  const ref = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || !enabled) {
      return undefined;
    }
    const fit = () => {
      const top = element.getBoundingClientRect().top + window.scrollY;
      element.style.height = `${Math.max(min, window.innerHeight - top - bottom)}px`;
    };
    fit();
    // What sits above it (alerts, banners) moves it down; the page's body grows with it.
    const observer = new ResizeObserver(fit);
    observer.observe(document.body);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [bottom, min, enabled]);
  return ref;
}
