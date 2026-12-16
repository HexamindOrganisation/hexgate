/**
 * The text typed in the assistant's composers, by project, kept outside
 * them. On a blank project one composer replaces another (the centred
 * prompt, the big chat, the inspector's panel); sharing the text, the one
 * that takes over shows what was being typed, and a first message refused
 * after its prompt has gone comes back in the composer now on screen. Each
 * project keeps its own: another starts empty, so nothing typed for one is
 * sent to the next, and coming back finds what was left there.
 */
import { useCallback } from "react";
import { create } from "zustand";

const useDrafts = create<Record<string, string>>(() => ({}));

type Update = string | ((now: string) => string);

function setDraft(key: string, update: Update): void {
  useDrafts.setState((drafts) => {
    const now = drafts[key] ?? "";
    const next = typeof update === "function" ? update(now) : update;
    return next === now ? drafts : { ...drafts, [key]: next };
  });
}

/** The draft kept for `key`, and its setter. */
export function useComposerDraft(
  key: string,
): [string, (update: Update) => void] {
  const value = useDrafts((drafts) => drafts[key] ?? "");
  const set = useCallback((update: Update) => setDraft(key, update), [key]);
  return [value, set];
}

/** Where the caret (or the selection) last stood in each key's draft. Not
 * state: nothing renders from it, a composer taking over reads it once. */
const carets = new Map<string, [number, number]>();

/** Notes where the caret stands in `key`'s draft, as the user moves it. */
export function rememberCaret(key: string, start: number, end: number): void {
  carets.set(key, [start, end]);
}

/**
 * Focuses `box`, the composer taking over `key`'s draft, with its caret
 * where it stood in the one it replaces: a box that has just appeared would
 * otherwise put it at the start of the text.
 */
export function focusComposer(
  box: HTMLTextAreaElement | null | undefined,
  key: string,
): void {
  if (!box) return;
  box.focus({ preventScroll: true });
  const [start, end] = carets.get(key) ?? [box.value.length, box.value.length];
  const length = box.value.length;
  box.setSelectionRange(Math.min(start, length), Math.min(end, length));
}

/** Forgets every draft: on logout, for the next user. */
export function clearComposerDrafts(): void {
  useDrafts.setState({}, true);
  carets.clear();
}
