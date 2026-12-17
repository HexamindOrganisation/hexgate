import { useEffect, useState, type ReactNode } from "react";

import { afterLayout, nextFrame } from "@/lib/next_frame";

/** How long a collapse or an unfold takes; the transition below. */
const COLLAPSE_MS = 500;

/**
 * Shows `children` while `open`, unfolding and collapsing them (height and
 * opacity) when `open` changes, so what sits below slides instead of jumping.
 * Nothing animates on the first render: a page opening shows them as they
 * are. Closed, they stay just long enough to collapse, then unmount.
 */
export function Collapse({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  // Mounted at once, still folded, when it opens; unfolded a frame later.
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    // The folded state must be laid out before it unfolds.
    if (open) return afterLayout(() => setExpanded(true));
    const collapse = nextFrame(() => setExpanded(false));
    const unmount = window.setTimeout(() => setMounted(false), COLLAPSE_MS);
    return () => {
      collapse();
      window.clearTimeout(unmount);
    };
  }, [open]);

  if (!mounted) return null;
  return (
    <div
      aria-hidden={!expanded || undefined}
      className="grid shrink-0 transition-[grid-template-rows,opacity] duration-500 ease-[cubic-bezier(0.45,0,0.2,1)] motion-reduce:transition-none"
      style={{
        gridTemplateRows: expanded ? "1fr" : "0fr",
        opacity: expanded ? 1 : 0,
      }}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
