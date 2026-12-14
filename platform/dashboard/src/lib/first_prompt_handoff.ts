/**
 * Where the blank project's centred composer stood when it left, and a copy
 * of how it looked, for the composer that replaces it to fly down from there:
 * the big chat's, on a first message, or the inspector panel's, when a first
 * file is made by hand. The other way too: the panel's, when the project is
 * blank again in place, for the centred prompt's to fly up from.
 *
 * The leaving side records them; the composer mounted in its
 * place takes them once, on the same project only: a project switch replaces
 * the whole page, and a composer there must not fly in from the last one's
 * prompt. A handover left untaken goes stale, so an unrelated later mount
 * never flies in from an old spot. While a composer flies, what
 * must follow its landing (the panel narrowing) waits for it.
 */

const STALE_MS = 1500;

export interface ComposerHandoff {
  /** The centred composer's box. */
  rect: DOMRect;
  /** A copy of the centred composer, its placeholder and buttons, for the
   * stand-in to show as it leaves. */
  look: HTMLElement;
}

let pending: (ComposerHandoff & { at: number; projectId: string }) | null =
  null;

/** Records the leaving composer (the centred one as the first message leaves,
 * or the panel's as the project is blank again): its box and a copy of
 * `composer` as it looks, on `projectId`. */
export function handOffComposer(
  rect: DOMRect,
  composer: HTMLElement,
  projectId: string,
): void {
  pending = {
    rect,
    look: composer.cloneNode(true) as HTMLElement,
    at: performance.now(),
    projectId,
  };
}

/** Records `composer` where it stands now, if it is there: a composer that
 * has already gone hands nothing over. */
export function handOffComposerOf(
  composer: HTMLElement | null | undefined,
  projectId: string,
): void {
  if (composer) {
    handOffComposer(composer.getBoundingClientRect(), composer, projectId);
  }
}

/** What was recorded on `projectId`, once: null when nothing was, it went
 * stale, or it came from another project. */
export function takeComposerHandoff(projectId: string): ComposerHandoff | null {
  const taken = pending;
  pending = null;
  if (!taken || taken.projectId !== projectId) return null;
  if (performance.now() - taken.at > STALE_MS) return null;
  return { rect: taken.rect, look: taken.look };
}

/** Who waits for the composer in flight to land; null while none flies. */
let landWaiters: Set<() => void> | null = null;

/** A composer took off (useComposerFlight): until `landed`, what waits for
 * it (`onComposerLanded`) waits. */
export function composerTakingOff(): void {
  landWaiters ??= new Set();
}

/** The composer in flight landed, or its flight was cut short. */
export function composerLanded(): void {
  const waiting = landWaiters;
  landWaiters = null;
  waiting?.forEach((run) => run());
}

/** Runs `run` once no composer flies: at once when none does. Returns a
 * cancel. */
export function onComposerLanded(run: () => void): () => void {
  if (!landWaiters) {
    run();
    return () => {};
  }
  const waiting = landWaiters;
  waiting.add(run);
  return () => waiting.delete(run);
}

/** Whether the viewer asked for reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
