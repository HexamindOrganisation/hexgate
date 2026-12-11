/**
 * Policy YAML editor (CodeMirror 6) — replaces the plain <textarea> at
 * the heart of /policies.
 *
 * Features:
 *   * YAML syntax highlighting via @codemirror/lang-yaml
 *   * Line numbers + lint gutter (inline error markers)
 *   * Server validation results piped in via the `diagnostics` prop —
 *     mapped to CodeMirror Diagnostics in `./diagnostics`, pushed
 *     imperatively via `setDiagnostics` so we control exactly when they
 *     show vs clear (the parent clears them on edit; we follow)
 *   * `import:` paths as links: Ctrl/⌘ click opens the file (`./importLinks`)
 *
 * Validation stays server-side. CodeMirror's lint extension is only the
 * rendering surface for diagnostics — the source of truth is the
 * platform's `/policies/validate` endpoint.
 */
import { useEffect, useMemo, useState } from "react";
import CodeMirror, { type EditorView } from "@uiw/react-codemirror";
import { yaml } from "@codemirror/lang-yaml";
import { lintGutter, linter, setDiagnostics } from "@codemirror/lint";

import type { PolicyValidationError } from "@/lib/api";
import type { ImportFacts } from "@/lib/imports";
import { safely } from "@/lib/safely";
import {
  assistantLineMarks,
  policyModeDecorations,
  setAssistantLines,
} from "./decorations";
import {
  diagnosticCopyTheme,
  lintInfoTheme,
  toCodemirrorDiagnostics,
} from "./diagnostics";
import {
  importDiagnostics,
  importLinks,
  setImportContext,
} from "./importLinks";
import { keepCursorInView } from "./keepCursorInView";
import { codeTheme } from "./theme";
import { useIsDark } from "@/lib/theme";

// @uiw/react-codemirror dispatches `StateEffect.reconfigure` whenever
// `extensions`, `basicSetup`, `onChange`, etc. change reference. Defining
// these once at module scope (where stability is free) prevents the
// editor from reconfiguring on every parent re-render — important because
// the parent of <PolicyEditor> re-renders on every keystroke as `value`
// updates.
//
// `setDiagnostics` (used in the effect below) writes into the lint state,
// which `lintGutter()` does not install: without it in the config,
// `setDiagnostics` appends it on the fly, and the wrapper's next reconfigure
// (the parent's `onChange` is a new function on every render) drops it, so
// the underline vanished a moment after it showed while the gutter dots,
// which are in the config, stayed. `linter(null)` puts the lint state in the
// config with no source of its own: the imperative push stays the only
// signal.
const EXTENSIONS = [
  yaml(),
  linter(null),
  lintGutter(),
  diagnosticCopyTheme,
  lintInfoTheme,
  keepCursorInView,
  policyModeDecorations,
  assistantLineMarks,
  importLinks,
];

const BASIC_SETUP = {
  lineNumbers: true,
  // Folding is more annoying than useful at ~50-100 line policies.
  foldGutter: false,
  highlightActiveLine: true,
  highlightActiveLineGutter: true,
  // Defer until we wire JSON-schema-driven completions.
  autocompletion: false,
  // The import completion (./importLinks) brings the keys it needs; the
  // default ones would take Ctrl-Space anywhere and Enter in an import list.
  completionKeymap: false,
  // No meaningful bracket pairs in YAML.
  bracketMatching: false,
  closeBrackets: false,
  searchKeymap: true,
} as const;

export interface PolicyEditorProps {
  value: string;
  onChange: (next: string) => void;
  /**
   * Server-side validation errors. Line-anchored ones render as gutter
   * markers; role-only errors (no line) are dropped here — the parent's
   * error list surfaces them above the editor instead.
   */
  diagnostics?: PolicyValidationError[] | null;
  /** The 1-based lines the assistant's latest change wrote, ascending,
   * painted green; null or empty paints none. */
  assistantLines?: readonly number[] | null;
  /** The open file's project path, which its `import:` paths resolve
   * from. Without it, or without `onOpenImport`, imports are plain text. */
  importFrom?: string;
  /** The files an import may name, with what each offers an importer. */
  importFiles?: ReadonlyMap<string, ImportFacts>;
  /** Opens the file an `import:` path names (its project path). */
  onOpenImport?: (path: string) => void;
  readOnly?: boolean;
  className?: string;
  /** Grow with the text up to this height, then scroll, rather than fill
   * the parent's height (a CSS length, such as "440px"). */
  maxHeight?: string;
}

export function PolicyEditor({
  value,
  onChange,
  diagnostics,
  assistantLines,
  importFrom,
  importFiles,
  onOpenImport,
  readOnly = false,
  className,
  maxHeight,
}: PolicyEditorProps) {
  const dark = useIsDark();
  const theme = useMemo(() => codeTheme(dark), [dark]);

  // The view as state, not through a ref: on mount there is no view yet when
  // the effects run, so what is known from the first render (the assistant's
  // lines, lints already cached when the page is opened again) waits for it
  // instead of being lost.
  const [view, setView] = useState<EditorView | null>(null);

  // Before the lints below: what the imports are checked against.
  useEffect(() => {
    view?.dispatch({
      effects: setImportContext.of(
        importFrom !== undefined && onOpenImport !== undefined
          ? {
              file: importFrom,
              files: importFiles ?? new Map(),
              open: onOpenImport,
            }
          : null,
      ),
    });
  }, [view, importFrom, importFiles, onOpenImport]);

  // Push the latest validation results into the lint state, with the
  // `import:` entries the SDK would refuse (one list holds both). Empty
  // clears the gutter markers. Each part is guarded, and so is the push: a
  // failure drops that part's marks (the banner still lists the lints)
  // instead of unmounting the app, which has no error boundary.
  useEffect(() => {
    if (!view) return;
    const server = safely(
      "Marking the lints in the editor",
      () =>
        diagnostics ? toCodemirrorDiagnostics(view.state, diagnostics) : [],
      [],
    );
    const imports = safely(
      "Marking the refused imports",
      () => importDiagnostics(view.state),
      [],
    );
    safely(
      "Pushing the lints",
      () => view.dispatch(setDiagnostics(view.state, [...server, ...imports])),
      undefined,
    );
  }, [view, diagnostics, importFrom, importFiles, onOpenImport]);

  useEffect(() => {
    view?.dispatch({ effects: setAssistantLines.of(assistantLines ?? []) });
  }, [view, assistantLines]);

  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      onCreateEditor={setView}
      extensions={EXTENSIONS}
      readOnly={readOnly}
      theme={theme}
      basicSetup={BASIC_SETUP}
      className={className}
      height={maxHeight ? undefined : "100%"}
      maxHeight={maxHeight}
    />
  );
}
