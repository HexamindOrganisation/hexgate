/**
 * The typing focus, carried from one assistant composer to the next when one
 * replaces another: the blank project's centred prompt by the big chat, the
 * big chat by the inspector's panel. The leaving side says it had the focus;
 * the composer mounted in its place takes it, once. Left untaken, it goes
 * stale, so an unrelated later mount never steals the focus.
 */

const STALE_MS = 1500;

let passedAt: number | null = null;

/** Says the leaving composer had the focus, for the next one to take. */
export function passComposerFocus(): void {
  passedAt = performance.now();
}

/** Whether a leaving composer passed the focus, recently. Taken, it is
 * cleared once the current task ends rather than at once, so a render React
 * runs twice (StrictMode) reads the same answer both times. */
export function takeComposerFocus(): boolean {
  const at = passedAt;
  if (at === null) return false;
  setTimeout(() => {
    if (passedAt === at) passedAt = null;
  }, 0);
  return performance.now() - at <= STALE_MS;
}
