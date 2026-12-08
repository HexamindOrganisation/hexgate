/** Runs `fn` on the next animation frame (a timer where frames don't run, as
 * in tests); returns its cancel. */
export function nextFrame(fn: () => void): () => void {
  if (typeof window.requestAnimationFrame !== "function") {
    const id = window.setTimeout(fn, 16);
    return () => window.clearTimeout(id);
  }
  const id = window.requestAnimationFrame(fn);
  return () => window.cancelAnimationFrame(id);
}

/** Runs `fn` two frames from now, once what was just rendered has been laid
 * out: the start of a transition must be laid out before it moves. Returns
 * its cancel. */
export function afterLayout(fn: () => void): () => void {
  let second = () => {};
  const first = nextFrame(() => {
    second = nextFrame(fn);
  });
  return () => {
    first();
    second();
  };
}
