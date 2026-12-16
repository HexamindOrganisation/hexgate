/**
 * The typing focus, carried from one assistant composer to the next when one
 * replaces another: the blank project's centred prompt by the big chat, the
 * big chat by the inspector's panel. The leaving side says it had the focus;
 * the composer mounted in its place takes it, once, on the same project
 * only (another project's page is not a composer replacing this one). Left
 * untaken, it goes stale, so an unrelated later mount never steals it.
 */

const STALE_MS = 1500;

let passed: { at: number; projectId: string } | null = null;

/** Says the leaving composer, on `projectId`, had the focus, for the next
 * one there to take. */
export function passComposerFocus(projectId: string): void {
  passed = { at: performance.now(), projectId };
}

/** Whether a leaving composer passed the focus, recently. Taken, it is
 * cleared once the current task ends rather than at once, so a render React
 * runs twice (StrictMode) reads the same answer both times. */
export function takeComposerFocus(projectId: string): boolean {
  const given = passed;
  if (given === null) return false;
  setTimeout(() => {
    if (passed === given) passed = null;
  }, 0);
  return (
    given.projectId === projectId && performance.now() - given.at <= STALE_MS
  );
}
