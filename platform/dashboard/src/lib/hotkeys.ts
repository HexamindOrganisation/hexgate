/**
 * Guards for page-wide keyboard shortcuts: a shortcut must never hijack
 * typing, so presses inside an input, a contenteditable or the CodeMirror
 * policy editor (which binds keys of its own) are left alone.
 */

export function isEditableTarget(t: EventTarget | null): boolean {
  return (
    t instanceof HTMLElement &&
    (t.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) ||
      t.closest(".cm-editor") !== null)
  );
}

/** How the ⌘/Ctrl modifier is written on this platform, for tooltips. */
export const MOD_KEY_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? "⌘"
    : "Ctrl+";

/** A plain ⌘/Ctrl + `key` press: no key repeat, no Alt, and no Shift unless
 * `allowShift`, for a character some layouts type with Shift (AZERTY's "."). */
export function isModKey(
  e: KeyboardEvent,
  key: string,
  { allowShift = false } = {},
): boolean {
  return (
    !e.repeat &&
    !e.altKey &&
    (allowShift || !e.shiftKey) &&
    (e.metaKey || e.ctrlKey) &&
    e.key.toLowerCase() === key
  );
}
