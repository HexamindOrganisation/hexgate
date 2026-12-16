/**
 * Runs `fn`, and gives `fallback` if it throws, logging what failed. For
 * best-effort work run while React renders or in an effect (such as placing
 * a lint on a line by inference), where an exception would otherwise unmount
 * the whole app: the dashboard has no error boundary.
 */
export function safely<T>(what: string, fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    console.error(`${what} failed; carrying on without it`, err);
    return fallback;
  }
}
