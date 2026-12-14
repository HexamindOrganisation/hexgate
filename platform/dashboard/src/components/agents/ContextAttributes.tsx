import { Fingerprint } from "lucide-react";

import type {
  AttributeSpec,
  AttributesSchema,
  AuditWindow,
  ContextAttributesHistory,
  ObservedAttributeKey,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { DocsLink } from "@/components/DocsLink";
import { RANGE_LABEL } from "@/lib/date-range";
import { formatAbsolute, formatRelative, pluralise } from "@/lib/format";

/** The window the section reads: the endpoint's default. One constant for the query
 * key, the request and the copy. */
export const CONTEXT_ATTRIBUTES_WINDOW: AuditWindow = "7d";
const WINDOW_LABEL = `last ${RANGE_LABEL[CONTEXT_ATTRIBUTES_WINDOW]}`;
const DECLARING_DOCS_PATH = "/sdk#declaring-caller-attributes";
/** Below this, a share rounds to 0%: show "<1%" so a key that was seen reads
 * apart from one that wasn't. */
const MIN_SHOWN_SHARE = 0.01;
const PERCENT = 100;
const NONE = "—";
const UNREGISTERED_COPY =
  "Agent not registered yet — run `hexgate register` to populate.";
const OTHER_TYPE = "other";
const OTHER_TYPE_TITLE =
  "Not a contract type (float, null, object or mixed array)";
const DRIFT_TONE = "border-approval/35 text-approval";

type AttributeDrift = "not-seen" | "undeclared";

const DRIFT_LABEL: Record<AttributeDrift, string> = {
  "not-seen": `not seen in ${WINDOW_LABEL}`,
  undeclared: "not declared",
};

const DRIFT_TITLE: Record<AttributeDrift, string> = {
  "not-seen": `Declared, but no caller sent it in decisions over the ${WINDOW_LABEL}.`,
  undeclared:
    "Callers sent this key, but the agent's contract doesn't declare it.",
};

interface AttributeRow {
  key: string;
  declared: AttributeSpec | null;
  observed: ObservedAttributeKey | null;
  drift: AttributeDrift | null;
}

/** The hub's query state, as the section needs it. */
export interface ObservedAttributes {
  history: ContextAttributesHistory | undefined;
  error: boolean;
}

/**
 * Declared keys first, in contract order, then observed keys the contract
 * lacks, in server order. Markers only when a contract exists, and "not seen"
 * only when the history is evidence: some runs, no keys dropped by the
 * server's cap (it drops the least-seen first, so a rare declared key may be
 * there), and no unreadable bags (their keys are never extracted).
 */
export function compareAttributes(
  declared: AttributesSchema | null,
  history: ContextAttributesHistory | undefined,
): AttributeRow[] {
  const contract = declared?.attributes ?? {};
  const observedByKey = new Map(history?.keys.map((k) => [k.key, k]) ?? []);
  const canMarkNotSeen =
    history !== undefined &&
    history.runs_total > 0 &&
    !history.keys_truncated &&
    history.unparsable_rows === 0;

  const declaredRows = Object.entries(contract).map(
    ([key, spec]): AttributeRow => {
      const observed = observedByKey.get(key) ?? null;
      return {
        key,
        declared: spec,
        observed,
        drift: observed === null && canMarkNotSeen ? "not-seen" : null,
      };
    },
  );
  const extraRows = (history?.keys ?? [])
    .filter((k) => !Object.hasOwn(contract, k.key))
    .map(
      (observed): AttributeRow => ({
        key: observed.key,
        declared: null,
        observed,
        drift: declared === null ? null : "undeclared",
      }),
    );
  return [...declaredRows, ...extraRows];
}

function formatShare(share: number): string {
  if (share > 0 && share < MIN_SHOWN_SHARE) return "<1%";
  return `${Math.round(share * PERCENT)}%`;
}

/** The `ctx.*` keys an agent declares next to those its callers sent. */
export function ContextAttributesSection({
  declared,
  unregistered,
  observed,
}: {
  declared: AttributesSchema | null;
  unregistered: boolean;
  /** Omitted, only the contract is shown: no Observed column. */
  observed?: ObservedAttributes;
}) {
  const rows = compareAttributes(declared, observed?.history);
  return (
    <section className="rounded-xl border border-border bg-card">
      <div className="px-5 py-4 border-b border-border flex items-center gap-2">
        <Fingerprint className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">Context attributes</span>
        {declared !== null && (
          <Badge variant="outline" className="ml-1 font-mono text-[11px]">
            {Object.keys(declared.attributes).length}
          </Badge>
        )}
      </div>
      <div className="px-5 py-3 text-xs text-muted-foreground flex flex-wrap items-center gap-2">
        <SectionSubtitle declared={declared} unregistered={unregistered} />
      </div>
      {rows.length > 0 && (
        <table className="w-full text-xs border-t border-border">
          <thead className="text-left text-[11px] text-muted-foreground">
            <tr>
              <th className="px-5 py-2 font-medium">Key</th>
              <th className="px-2 py-2 font-medium">Declared</th>
              {observed && <th className="px-2 py-2 font-medium">Observed</th>}
              <th className="px-5 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <AttributeRowView
                key={row.key}
                row={row}
                showObserved={!!observed}
              />
            ))}
          </tbody>
        </table>
      )}
      {observed && <ObservedStatus observed={observed} />}
    </section>
  );
}

function SectionSubtitle({
  declared,
  unregistered,
}: {
  declared: AttributesSchema | null;
  unregistered: boolean;
}) {
  if (unregistered) return UNREGISTERED_COPY;
  if (declared !== null) {
    return `Declared in the manifest; observed over the ${WINDOW_LABEL}.`;
  }
  return (
    <>
      <span>No contract declared.</span>
      <DocsLink
        compact
        path={DECLARING_DOCS_PATH}
        label="Declare caller attributes"
      />
    </>
  );
}

function AttributeRowView({
  row,
  showObserved,
}: {
  row: AttributeRow;
  showObserved: boolean;
}) {
  const { declared, observed, drift } = row;
  return (
    <tr className="align-top">
      <td className="px-5 py-2">
        <div className="font-mono text-foreground">{row.key}</div>
        {declared?.description && (
          <div className="text-[11px] text-muted-foreground">
            {declared.description}
          </div>
        )}
      </td>
      <td className="px-2 py-2">
        {declared ? (
          <span className="flex flex-wrap items-baseline gap-1.5">
            <span className="font-mono">{declared.type}</span>
            {declared.required && (
              <Badge variant="outline" className="text-[9px] py-0">
                required
              </Badge>
            )}
            {declared.enum && (
              <span className="font-mono text-muted-foreground">
                {declared.enum.join(" | ")}
              </span>
            )}
          </span>
        ) : (
          NONE
        )}
      </td>
      {showObserved && (
        <td className="px-2 py-2">
          {observed ? <ObservedCell observed={observed} /> : NONE}
        </td>
      )}
      <td className="px-5 py-2 text-right">
        {drift && (
          <Badge
            variant="outline"
            title={DRIFT_TITLE[drift]}
            className={DRIFT_TONE}
          >
            {DRIFT_LABEL[drift]}
          </Badge>
        )}
      </td>
    </tr>
  );
}

function ObservedCell({ observed }: { observed: ObservedAttributeKey }) {
  return (
    <span className="flex flex-wrap items-baseline gap-1.5">
      <span className="font-mono">
        {observed.types.map((type, i) => (
          <span
            key={type}
            title={type === OTHER_TYPE ? OTHER_TYPE_TITLE : undefined}
          >
            {i > 0 && ", "}
            {type}
          </span>
        ))}
      </span>
      <span className="text-muted-foreground">
        {formatShare(observed.share)}
      </span>
      <span
        className="text-muted-foreground"
        title={formatAbsolute(observed.last_seen)}
      >
        {formatRelative(observed.last_seen)}
      </span>
    </span>
  );
}

function ObservedStatus({ observed }: { observed: ObservedAttributes }) {
  const lines = observedStatusLines(observed);
  return (
    <div className="px-5 py-3 border-t border-border space-y-1 text-[11px] text-muted-foreground">
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

function observedStatusLines({ history, error }: ObservedAttributes): string[] {
  if (error) return ["Couldn't load the observed attributes."];
  if (!history) return ["Loading observed attributes…"];
  if (history.runs_total === 0) return [`No runs in the ${WINDOW_LABEL}.`];
  const footer = [
    `${pluralise(history.runs_total, "run")} in the ${WINDOW_LABEL}`,
  ];
  if (history.runs_without_attributes > 0) {
    footer.push(`${history.runs_without_attributes} sent no attributes`);
  }
  if (history.unparsable_rows > 0) {
    footer.push(
      `${history.unparsable_rows} unreadable (truncated) bags skipped`,
    );
  }
  const lines = [footer.join(" · ")];
  if (history.keys_truncated) {
    lines.push(
      "Showing the most frequent keys only; 'not seen' markers are off.",
    );
  } else if (history.unparsable_rows > 0) {
    lines.push("Some bags were unreadable; 'not seen' markers are off.");
  }
  return lines;
}
