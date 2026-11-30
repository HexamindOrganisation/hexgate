/**
 * Whether an element is at least `px` wide, kept up to date as it resizes.
 * It follows the element, not the window: a card in a pane the user widens
 * changes layout though the window did not. Measured before the first paint,
 * so a wide card never shows its narrow layout first; always false where
 * ResizeObserver is missing.
 */

import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export function useWiderThan<T extends HTMLElement>(
  px: number,
): [ref: RefObject<T | null>, wide: boolean] {
  const ref = useRef<T>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setWide(el.clientWidth >= px);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [px]);
  return [ref, wide];
}
