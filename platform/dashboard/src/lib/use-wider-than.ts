/**
 * Whether an element is at least `px` wide, kept up to date as it resizes.
 * It follows the element, not the window: a card in a pane the user widens
 * changes layout though the window did not. False until the first
 * measurement, and always false where ResizeObserver is missing.
 */

import { useEffect, useRef, useState, type RefObject } from "react";

export function useWiderThan<T extends HTMLElement>(
  px: number,
): [ref: RefObject<T | null>, wide: boolean] {
  const ref = useRef<T>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // The browser reports once on observe, so the first width needs no read.
    const observer = new ResizeObserver(() => setWide(el.clientWidth >= px));
    observer.observe(el);
    return () => observer.disconnect();
  }, [px]);
  return [ref, wide];
}
