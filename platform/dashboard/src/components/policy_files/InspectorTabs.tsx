import { useMemo, useState } from "react";
import { dump } from "js-yaml";
import {
  AlertTriangle,
  FlaskConical,
  Info,
  ListChecks,
  Maximize2,
  Minimize2,
  Network,
  Sparkles,
} from "lucide-react";

import type {
  PolicyFileDraft,
  PolicyLint,
  PolicyMatrix,
  ResolvedPolicy,
} from "@/lib/api";
import { AssistantPane } from "@/components/assistant/AssistantPane";
import { Badge } from "@/components/ui/badge";
import { AgentGraphPicker } from "./AgentGraphPicker";
import { TestPanel } from "./TestPanel";
import { cn } from "@/lib/utils";
import { MATRIX_MODE_TONE } from "@/lib/policy_files";
import { verdictLabel } from "@/lib/policy";
import { useAssistantConfig, type AssistantEditor } from "@/lib/assistant";
import { MOD_KEY_LABEL } from "@/lib/hotkeys";
import { useUi } from "@/lib/ui";

type Tab = "assistant" | "resolved" | "lints" | "test";

/** The header's action buttons, Graph and Focus. */
const HEADER_BUTTON =
  "inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";

function modeBadge(mode: string | undefined) {
  if (mode === "allow" || mode === "deny" || mode === "approval_required") {
    return verdictLabel(mode) as "allow" | "deny" | "approval";
  }
  return "default" as const;
}

/** A tool's name and kind tag, the same in the grid and the table. */
function ToolLabel({
  label,
  tag,
  kind,
}: {
  label: string;
  tag?: string | null;
  kind: string;
}) {
  return (
    <>
      <span className="font-mono">{label}</span>
      {tag && (
        <span
          className={cn(
            "ml-1.5 rounded px-1 py-0.5 text-[9px] uppercase tracking-wider",
            kind === "admission"
              ? "bg-primary/15 text-primary"
              : "bg-muted text-muted-foreground",
          )}
        >
          {tag}
        </span>
      )}
    </>
  );
}

type ToolKind = "tool" | "mcp" | "reach" | "admission";
const _KIND_ORDER: Record<ToolKind, number> = {
  tool: 0,
  mcp: 1,
  reach: 2,
  admission: 3,
};

/** The resolved policy folds agent-level policy into the same tool map: reach
 * lowers to ``agent.tool:``/``agent.handoff:`` and admission to ``agent.run``.
 * Classify a raw key so those show as reach/admission with a readable label
 * instead of a raw ``agent.*`` tool row. */
function classifyTool(key: string): {
  kind: ToolKind;
  label: string;
  tag?: string;
} {
  if (key === "agent.run") {
    return { kind: "admission", label: "start this agent", tag: "admission" };
  }
  const reach = /^agent\.(tool|handoff):(.+)$/.exec(key);
  if (reach) {
    return {
      kind: "reach",
      label: reach[2],
      tag: reach[1] === "tool" ? "as tool" : "handoff",
    };
  }
  if (key.startsWith("mcp-")) {
    return { kind: "mcp", label: key.slice(4), tag: "mcp" };
  }
  // Any other lowered agent-level key (a future agent.* form) still reads as an
  // agent edge, never a raw `agent.foo` tool row.
  if (key.startsWith("agent.")) {
    return { kind: "reach", label: key.slice("agent.".length), tag: "agent" };
  }
  return { kind: "tool", label: key };
}

/** Classified rows, grouped plain tools, MCP, reach, then admission (the
 * agent.* keys read last), each group by label. Classifies each key once. */
function sortToolRows(names: string[]) {
  return names
    .map((name) => ({ name, ...classifyTool(name) }))
    .sort(
      (a, b) =>
        _KIND_ORDER[a.kind] - _KIND_ORDER[b.kind] ||
        a.label.localeCompare(b.label),
    );
}

/**
 * Right pane: the policy assistant (Assistant, when the platform enables it),
 * the composed policy (Resolved), analyzer lints (Lints), and the decision
 * tester (Test), plus a policy-graph launcher. Resolved + Lints
 * reflect the unsaved draft when one is active (the page feeds preview results
 * through); otherwise stored state.
 */
export function InspectorTabs({
  projectId,
  resolved,
  matrix,
  lints,
  draft,
  resolves,
  modular,
  previewing,
  agentNames,
  inspectAgent,
  onInspectAgentChange,
  editor,
}: {
  projectId: string;
  resolved: ResolvedPolicy | undefined | null;
  /** Engine-tabulated roles x tools for the same draft-or-saved policy. */
  matrix: PolicyMatrix | undefined | null;
  lints: PolicyLint[];
  draft: PolicyFileDraft | null;
  resolves: boolean;
  modular: boolean;
  previewing: boolean;
  agentNames: string[];
  inspectAgent: string;
  onInspectAgentChange: (agent: string) => void;
  /** The open file and the files with unsaved edits. With unsaved edits the
   * graph opens in a new tab so they survive. */
  editor: AssistantEditor;
}) {
  const [picked, setPicked] = useState<Tab>("assistant");
  const focus = useUi((s) => s.focus);
  const toggleFocus = useUi((s) => s.toggleFocus);
  const config = useAssistantConfig(projectId);
  const assistantEnabled = config.data?.enabled ?? false;
  // The page opens on the assistant. The tab picked stays picked; it shows
  // only while the platform enables it, Resolved standing in when it does
  // not. Until the config answers, no tab shows, so the pane never swaps
  // under the user once it arrives.
  const tab: Tab | null =
    picked !== "assistant" || assistantEnabled
      ? picked
      : config.isPending
        ? null
        : "resolved";
  const [graphOpen, setGraphOpen] = useState(false);
  const errorCount = lints.filter((l) => l.severity === "error").length;
  // Roles come from whatever resolved — a compose project has no separate role
  // registry; the resolved policy's keys are the roles that composed.
  const roleNames = useMemo(
    () => (resolved ? Object.keys(resolved).sort() : []),
    [resolved],
  );

  return (
    <div className="h-full flex flex-col">
      {/* data-inspector-tabs: unfolds as the inspector enters. Its wrapper's
          one row closes as the inspector leaves for the big chat, the bar
          held at its foot, so the bar rises out of sight (index.css). */}
      <div data-inspector-tabs-wrap className="grid overflow-hidden">
        {/* The row's item, free of padding and border: an item never
            shrinks below its own, so the row could not close to 0. */}
        <div className="min-h-0 self-end">
          <div
            data-inspector-tabs
            className="flex items-center gap-1 px-2 py-2 border-b border-border"
          >
            {/* The tabs scroll in a narrow pane; Graph and Focus always show. */}
            <div className="scrollbar-hover flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
              {assistantEnabled && (
                <TabButton
                  active={tab === "assistant"}
                  onClick={() => setPicked("assistant")}
                  Icon={Sparkles}
                  label="Assistant"
                />
              )}
              <TabButton
                active={tab === "resolved"}
                onClick={() => setPicked("resolved")}
                Icon={ListChecks}
                label="Resolved"
              />
              <TabButton
                active={tab === "lints"}
                onClick={() => setPicked("lints")}
                Icon={AlertTriangle}
                label="Lints"
                count={lints.length}
                danger={errorCount > 0}
              />
              <TabButton
                active={tab === "test"}
                onClick={() => setPicked("test")}
                Icon={FlaskConical}
                label="Test"
              />
              {previewing && (
                <span className="text-[10px] text-muted-foreground animate-pulse">
                  previewing…
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {modular && (
                <button
                  onClick={() => setGraphOpen(true)}
                  title="Open an agent's graph"
                  className={HEADER_BUTTON}
                >
                  <Network size={13} />
                  Graph
                </button>
              )}
              <button
                onClick={toggleFocus}
                aria-pressed={focus}
                aria-label="Focus"
                title={
                  focus ? "Leave Focus (Esc)" : `Focus (${MOD_KEY_LABEL}.)`
                }
                className={cn(
                  HEADER_BUTTON,
                  // An icon only, so the tabs keep their room at the default width.
                  "px-1.5 aria-pressed:bg-accent aria-pressed:text-foreground",
                )}
              >
                {focus ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
          </div>
        </div>
      </div>
      {graphOpen && (
        // Graphs are per agent: pick one and open its hub.
        <AgentGraphPicker
          projectId={projectId}
          newTab={editor.unsaved.length > 0}
          onClose={() => setGraphOpen(false)}
        />
      )}
      <div className="flex-1 overflow-hidden">
        {assistantEnabled && (
          <AssistantPane
            // A draft belongs to its project: another project starts empty.
            key={projectId}
            projectId={projectId}
            editor={editor}
            active={tab === "assistant"}
          />
        )}
        {tab === "resolved" && (
          <ResolvedTab
            resolved={resolved}
            matrix={matrix}
            resolves={resolves}
            modular={modular}
            roleNames={roleNames}
            agentNames={agentNames}
            inspectAgent={inspectAgent}
            onInspectAgentChange={onInspectAgentChange}
          />
        )}
        {tab === "lints" && <LintsTab lints={lints} />}
        {tab === "test" && (
          <TestPanel
            projectId={projectId}
            roleNames={roleNames}
            draft={draft}
            resolves={resolves}
          />
        )}
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  Icon,
  label,
  count,
  danger,
}: {
  active: boolean;
  onClick: () => void;
  Icon: typeof Info;
  label: string;
  count?: number;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "bg-primary text-primary-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      <Icon className="size-3" />
      {label}
      {count !== undefined && count > 0 && (
        <span
          className={cn(
            "rounded-full px-1.5 text-[10px]",
            danger ? "bg-deny/20 text-deny" : "bg-muted text-muted-foreground",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}

function ResolvedTab({
  resolved,
  matrix,
  resolves,
  modular,
  roleNames,
  agentNames,
  inspectAgent,
  onInspectAgentChange,
}: {
  resolved: ResolvedPolicy | undefined | null;
  matrix: PolicyMatrix | undefined | null;
  resolves: boolean;
  modular: boolean;
  roleNames: string[];
  agentNames: string[];
  inspectAgent: string;
  onInspectAgentChange: (agent: string) => void;
}) {
  const [role, setRole] = useState<string>("");
  const [view, setView] = useState<ResolvedView>("grid");
  const active = roleNames.includes(role) ? role : (roleNames[0] ?? "");

  if (!modular || !resolves || !resolved || roleNames.length === 0) {
    return (
      <div className="h-full grid place-items-center px-6 text-center">
        <p className="text-xs text-muted-foreground">
          {!resolves
            ? "The policy doesn't compose. See the Lints tab."
            : "Add a policy.yaml with grants to see the composed policy. (Classic projects enforce each agent's own policy.)"}
        </p>
      </div>
    );
  }

  const policy = resolved[active];
  const tools = policy?.tools ?? {};
  const rows = sortToolRows(Object.keys(tools)).map((r) => ({
    ...r,
    tp: tools[r.name],
  }));
  const defaultMode = policy?.default_policy?.mode;

  return (
    <div className="h-full flex flex-col">
      <AgentPicker
        inspectAgent={inspectAgent}
        agentNames={agentNames}
        onChange={onInspectAgentChange}
      />
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border">
        {view === "grid" ? (
          <span className="text-[11px] text-muted-foreground">
            Every role, side by side. Click a cell for its role's detail.
          </span>
        ) : (
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            {roleNames.map((r) => (
              <button
                key={r}
                onClick={() => setRole(r)}
                className={cn(
                  "rounded px-2 py-0.5 text-xs font-mono",
                  r === active
                    ? "bg-primary/15 text-primary font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {r}
              </button>
            ))}
          </div>
        )}
        <ViewSwitch view={view} onChange={setView} />
      </div>
      {view === "grid" ? (
        <ResolvedGrid
          matrix={matrix}
          onPick={(r) => {
            setRole(r);
            setView("table");
          }}
        />
      ) : view === "yaml" ? (
        <div className="flex-1 overflow-auto scrollbar-thin p-3">
          {/* The composed policy for this role as one document — boundaries +
              the role's capabilities merged. Read-only; edits happen in the
              files. */}
          <pre className="text-[11px] font-mono leading-relaxed whitespace-pre">
            {dumpPolicy(policy)}
          </pre>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto scrollbar-thin p-3 space-y-1">
          {/* The files' view; the grid is the engine's (role-wide
              constraints, file_scope), so say where they differ. */}
          <p className="pb-1 text-[11px] text-muted-foreground">
            Each tool's own entry. Role-wide constraints and file_scope apply on
            top; the grid shows what the engine enforces.
          </p>
          {defaultMode && (
            <div className="flex items-center justify-between gap-2 py-1 text-xs border-b border-border/50">
              <span className="text-muted-foreground italic">default</span>
              <Badge variant={modeBadge(defaultMode)}>{defaultMode}</Badge>
            </div>
          )}
          {rows.length === 0 ? (
            <p className="text-xs text-muted-foreground pt-2">
              No tools granted for this role.
            </p>
          ) : (
            rows.map(({ name, kind, label, tag, tp }) => {
              const constraints = tp?.constraints ?? [];
              return (
                <div
                  key={name}
                  className="flex items-start justify-between gap-2 py-1 text-xs border-b border-border/50"
                >
                  <div className="min-w-0">
                    <ToolLabel label={label} tag={tag} kind={kind} />
                    {constraints.length > 0 && (
                      <ul className="mt-0.5 text-[11px] text-muted-foreground font-mono space-y-0.5">
                        {constraints.map((c, i) => (
                          <li key={i}>{c}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <Badge variant={modeBadge(tp?.mode)}>{tp?.mode ?? "—"}</Badge>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/** Which executing agent's column to inspect. "*" is the generic view; a
 * named agent shows its own composed policy (a sub-agent it may reach, a
 * capability it's denied). The options are every agent the entry declares,
 * plus the current value if it's since been removed. */
function AgentPicker({
  inspectAgent,
  agentNames,
  onChange,
}: {
  inspectAgent: string;
  agentNames: string[];
  onChange: (agent: string) => void;
}) {
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 border-b border-border/60 text-[11px]">
      <span className="text-muted-foreground">Agent</span>
      <select
        value={inspectAgent}
        onChange={(e) => onChange(e.target.value)}
        className="w-40 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px]"
      >
        {Array.from(new Set(["*", ...agentNames, inspectAgent])).map((a) => (
          <option key={a} value={a}>
            {a === "*" ? "* (generic)" : a}
          </option>
        ))}
      </select>
    </div>
  );
}

type ResolvedView = "grid" | "table" | "yaml";

function ViewSwitch({
  view,
  onChange,
}: {
  view: ResolvedView;
  onChange: (v: ResolvedView) => void;
}) {
  return (
    <div className="flex items-center rounded-md border border-border p-0.5 shrink-0">
      {(["grid", "table", "yaml"] as const).map((v) => (
        <button
          key={v}
          onClick={() => onChange(v)}
          className={cn(
            "rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors",
            view === v
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {v}
        </button>
      ))}
    </div>
  );
}

/** Tools x roles, as the engine tabulates them (server-side
 * `hexgate.security.matrix`), so a cell never reads a grant the engine won't
 * enforce: reserved keys deny when unlisted, role-wide constraints count. */
export function ResolvedGrid({
  matrix,
  onPick,
  errorText = "Couldn't load the grid. The table and YAML views still work.",
}: {
  matrix: PolicyMatrix | undefined | null;
  onPick: (role: string) => void;
  errorText?: string;
}) {
  if (matrix === null) {
    return (
      <p className="px-3 py-4 text-xs text-muted-foreground">{errorText}</p>
    );
  }
  if (!matrix) {
    return (
      <p className="px-3 py-4 text-xs text-muted-foreground">Loading grid…</p>
    );
  }
  // Tools the matrix was asked about but the policy doesn't list get the
  // engine's fallback cells: show them too, marked, when complete.
  const listed = new Set(matrix.tools);
  const fallback = Object.keys(matrix.cells).filter(
    (t) =>
      !listed.has(t) &&
      matrix.roles.length > 0 &&
      matrix.roles.every((r) => matrix.cells[t][r]),
  );
  const rows = sortToolRows([...matrix.tools, ...fallback]);
  return (
    <div className="flex-1 overflow-auto scrollbar-thin">
      <table className="w-full border-separate border-spacing-0 text-xs">
        <thead>
          <tr>
            <th className="sticky left-0 top-0 z-10 border-b border-border bg-card px-3 py-2 text-left font-medium text-muted-foreground">
              Tool
            </th>
            {matrix.roles.map((r) => (
              <th
                key={r}
                className="sticky top-0 border-b border-border bg-card px-2 py-2 text-center font-mono font-medium"
              >
                {r}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, label, tag, kind }) => (
            <tr key={name}>
              <th
                scope="row"
                className="sticky left-0 border-b border-border/50 bg-card px-3 py-1.5 text-left font-normal"
              >
                <ToolLabel label={label} tag={tag} kind={kind} />
                {!listed.has(name) && (
                  <span className="ml-1.5 text-[10px] text-muted-foreground">
                    not in the policy
                  </span>
                )}
              </th>
              {matrix.roles.map((r) => {
                // Complete for every listed tool (server contract).
                const cell = matrix.cells[name][r];
                return (
                  <td
                    key={r}
                    className="border-b border-border/50 px-1.5 py-1 text-center"
                  >
                    <button
                      type="button"
                      onClick={() => onPick(r)}
                      title={cell.constraint ?? undefined}
                      className={cn(
                        "w-full rounded px-1.5 py-0.5 font-medium",
                        MATRIX_MODE_TONE[cell.mode],
                      )}
                    >
                      {cell.mode}
                      {cell.constraint && (
                        <>
                          <span aria-hidden> *</span>
                          <span className="sr-only">, constrained</span>
                        </>
                      )}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-3 py-2 text-[11px] text-muted-foreground">
        * constrained (hover for the condition). Any tool not shown:{" "}
        {matrix.roles
          .map((r) => {
            const d = matrix.defaults[r];
            return `${r} ${d.mode}${d.constraint ? ` (if ${d.constraint})` : ""}`;
          })
          .join(" · ")}
        .
        {matrix.aliased_default &&
          ` "default" mirrors ${matrix.aliased_default} (none declared).`}
      </p>
    </div>
  );
}

/** The resolved policy for one role, as a single YAML document. Drops the
 * catch-all `[key: string]` passthrough so only the real policy fields show. */
function dumpPolicy(policy: ResolvedPolicy[string] | undefined): string {
  if (!policy) return "# no policy for this role\n";
  const { default_policy, tools } = policy;
  const doc: Record<string, unknown> = {};
  if (default_policy) doc.default_policy = default_policy;
  doc.tools = tools ?? {};
  return dump(doc, { sortKeys: false, lineWidth: 100 });
}

function LintsTab({ lints }: { lints: PolicyLint[] }) {
  if (lints.length === 0) {
    return (
      <div className="h-full grid place-items-center px-6 text-center">
        <p className="text-xs text-muted-foreground">
          No lints — the policy composes cleanly.
        </p>
      </div>
    );
  }
  return (
    <div className="h-full overflow-y-auto scrollbar-thin p-3 space-y-1.5">
      {lints.map((l, i) => (
        <div
          key={i}
          className={cn(
            "rounded border p-2 text-xs",
            l.severity === "error"
              ? "border-deny/30 bg-deny/5"
              : l.severity === "warning"
                ? "border-approval/30 bg-approval/5"
                : "border-border bg-muted/30",
          )}
        >
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "font-mono text-[10px] uppercase",
                l.severity === "error"
                  ? "text-deny"
                  : l.severity === "warning"
                    ? "text-approval"
                    : "text-muted-foreground",
              )}
            >
              {l.severity}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {l.code}
            </span>
          </div>
          <p className="mt-0.5 text-foreground/90">{l.message}</p>
          {(l.source || l.role || l.tool) && (
            <p className="mt-0.5 text-[10px] text-muted-foreground font-mono">
              {[
                l.role && `role:${l.role}`,
                l.source,
                l.tool && `tool:${l.tool}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
