import { cn } from "@/lib/utils";

/** The hexkit "goo" loader: a shimmering label over three dots that fuse into a
 * liquid blob via the #pg-goo SVG filter. Shown while the turn is still
 * thinking. `elapsed`, when given, shows to the label's right (how long it
 * has been thinking); `small` draws compact dots, for under a reply's text. */
export function ThinkingGoo({
  elapsed,
  small = false,
  announce = true,
}: {
  elapsed?: string;
  small?: boolean;
  /** Whether it is its own live region. A caller that shows it again and
   * again within one turn announces the turn once elsewhere instead: a
   * region mounted already holding its text is read by some screen readers
   * each time, by others never. */
  announce?: boolean;
} = {}) {
  // One announcement: the visible label carries the status; the goo and the
  // ticking time are decorative (read every second, they would be noise).
  return (
    <div
      className={cn("flex flex-col", small ? "gap-0.5" : "gap-1.5")}
      role={announce ? "status" : undefined}
    >
      <span className="flex items-baseline gap-2 text-xs">
        <span className="pg-shimmer font-medium">Thinking…</span>
        {elapsed && (
          <span
            className="tabular-nums text-muted-foreground"
            aria-hidden
            data-testid="thinking-elapsed"
          >
            {elapsed}
          </span>
        )}
      </span>
      <div className={cn("pg-goo", small && "pg-goo-sm")} aria-hidden>
        <span className="d1" />
        <span className="d2" />
        <span className="d3" />
      </div>
    </div>
  );
}

/** One metaball filter: blurs the dots together, then sharpens the edge. */
function GooBlur({ id, blur }: { id: string; blur: number }) {
  return (
    <filter id={id} x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur in="SourceGraphic" stdDeviation={blur} result="b" />
      <feColorMatrix
        in="b"
        mode="matrix"
        values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -9"
      />
    </filter>
  );
}

/** The once-per-page SVG filters that gel the three dots into a metaball,
 * full size and compact. */
export function GooFilter() {
  return (
    <svg
      width="0"
      height="0"
      aria-hidden
      focusable="false"
      className="absolute"
    >
      <defs>
        <GooBlur id="pg-goo" blur={4} />
        <GooBlur id="pg-goo-sm" blur={2.3} />
      </defs>
    </svg>
  );
}
