import { memo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  CircleMinus,
  FileDiff,
  XCircle,
} from "lucide-react";

import { EffectView } from "@/components/assistant/EffectView";
import { FilesDiff } from "@/components/assistant/FilesDiff";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { UseQueryResult } from "@tanstack/react-query";

import type { ChangeCheck, ChangeCheckId, ChangeRead } from "@/lib/api";
import type { AssistantChange } from "@/lib/assistant";
import { usePolicyChange } from "@/lib/policy_files";
import { useWiderThan } from "@/lib/use-wider-than";
import { cn } from "@/lib/utils";

/** Card width from which the checks and the effect sit beside the diff. */
const WIDE_PX = 640;
/** The narrow card's tabs below the checks. */
type ChangeView = "files" | "effect";

/** The card's small section labels. */
const LABEL =
  "text-[10px] font-medium uppercase tracking-wide text-muted-foreground";

/** What each platform check proves, in the admin's words. */
const CHECK_LABEL: Record<ChangeCheckId, string> = {
  yaml: "Every file parses",
  composes: "The policy composes for every agent",
  lints: "No new lint error",
  dry_runs: "The sample calls get the expected decision",
  boundary: "No boundary loosened",
  bundle: "The enforcement bundle is rebuilt",
};

const STATUS_ICON = {
  pass: { Icon: CheckCircle2, tone: "text-allow", label: "passed" },
  warn: { Icon: AlertTriangle, tone: "text-approval", label: "warning" },
  fail: { Icon: XCircle, tone: "text-deny", label: "failed" },
  skipped: {
    Icon: CircleMinus,
    tone: "text-muted-foreground",
    label: "skipped",
  },
} as const;

/**
 * A change the assistant saved: its summary, the checks it passed, and its
 * files, each one's diff a click away. The stream carries names and checks
 * only; the files' text is read from the stored change. In a narrow pane the
 * diff and the effect are two tabs below the checks; from WIDE_PX on, the
 * checks and the effect are a column beside the diff.
 */
export const ChangeCard = memo(function ChangeCard({
  projectId,
  change,
}: {
  projectId: string;
  change: AssistantChange;
}) {
  const stored = usePolicyChange(projectId, change.change_id);
  // Kept here, not in ChangeFiles or ChangeDetail: an inactive tab's panel
  // unmounts, and the picked file and view must survive a visit to the other
  // tab or a change of layout.
  const [picked, setPicked] = useState(change.files[0].name);
  const [view, setView] = useState<ChangeView>("files");
  const [ref, wide] = useWiderThan<HTMLElement>(WIDE_PX);
  const checks = <CheckList checks={change.checks} />;
  const files = (
    <ChangeFiles
      change={change}
      stored={stored}
      picked={picked}
      onPick={setPicked}
    />
  );
  return (
    <section
      ref={ref}
      aria-label="Saved change"
      className="rounded-lg border border-border bg-muted/20 text-xs"
    >
      <header className="border-b border-border/60 px-3 py-2">
        <p className={LABEL}>Change saved</p>
        <p className="mt-0.5">{change.summary}</p>
      </header>
      {wide ? (
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="border-r border-border/60">
            {checks}
            <div className="border-t border-border/60">
              <p className={cn(LABEL, "px-3 pt-2")}>Effect</p>
              <ChangeEffect stored={stored} />
            </div>
          </div>
          {files}
        </div>
      ) : (
        <>
          {checks}
          <ChangeDetail
            stored={stored}
            files={files}
            view={view}
            onViewChange={setView}
          />
        </>
      )}
    </section>
  );
});

function CheckList({ checks }: { checks: ChangeCheck[] }) {
  return (
    <ul className="space-y-1 px-3 py-2">
      {checks.map((c) => (
        <CheckRow key={c.id} check={c} />
      ))}
    </ul>
  );
}

function CheckRow({ check }: { check: ChangeCheck }) {
  // The wire may carry a status or id newer than this build knows: such a
  // status is shown as it came, never as one this build does know.
  const known = STATUS_ICON[check.status] as
    | (typeof STATUS_ICON)[keyof typeof STATUS_ICON]
    | undefined;
  const status = known ?? {
    Icon: CircleHelp,
    tone: "text-muted-foreground",
    label: `status: ${check.status}`,
  };
  const { Icon } = status;
  return (
    <li className="flex items-start gap-1.5">
      <Icon
        aria-label={status.label}
        className={cn("mt-px size-3.5 shrink-0", status.tone)}
      />
      <div className="min-w-0">
        <p>
          {CHECK_LABEL[check.id] ?? check.id}
          {!known && (
            <span className="text-muted-foreground"> ({status.label})</span>
          )}
        </p>
        {check.detail && (
          <p className="break-words text-muted-foreground">{check.detail}</p>
        )}
      </div>
    </li>
  );
}

/** The narrow card's two views, Files and Effect, both read from the stored
 * change. A further view goes here and in the wide card's side column. */
function ChangeDetail({
  stored,
  files,
  view,
  onViewChange,
}: {
  stored: UseQueryResult<ChangeRead>;
  files: ReactNode;
  view: ChangeView;
  onViewChange: (view: ChangeView) => void;
}) {
  return (
    <Tabs
      value={view}
      // Radix hands back a string; the triggers below are the only values.
      onValueChange={(v) => onViewChange(v as ChangeView)}
      className="border-t border-border/60"
    >
      <TabsList
        aria-label="Change views"
        className="h-auto w-full justify-start rounded-none border-0 bg-transparent px-3 pt-1"
      >
        <TabsTrigger value="files">Files</TabsTrigger>
        <TabsTrigger value="effect">Effect</TabsTrigger>
      </TabsList>
      <TabsContent value="files" className="mt-0 border-t border-border/60">
        {files}
      </TabsContent>
      <TabsContent value="effect" className="mt-0 border-t border-border/60">
        <ChangeEffect stored={stored} />
      </TabsContent>
    </Tabs>
  );
}

function ChangeEffect({ stored }: { stored: UseQueryResult<ChangeRead> }) {
  return stored.data ? (
    <EffectView effect={stored.data.effect} />
  ) : (
    <p className="px-3 py-2 text-muted-foreground">
      {stored.isError
        ? "The change's effect could not be loaded."
        : "Loading the effect…"}
    </p>
  );
}

/** The change's files, one picked at a time, and the picked one's diff. */
function ChangeFiles({
  change,
  stored,
  picked,
  onPick,
}: {
  change: AssistantChange;
  stored: UseQueryResult<ChangeRead>;
  picked: string;
  onPick: (name: string) => void;
}) {
  const file = stored.data?.files.find((f) => f.name === picked);
  return (
    <div className="min-w-0">
      <Tabs value={picked} onValueChange={onPick}>
        <TabsList
          aria-label="Changed files"
          className="flex h-auto flex-wrap justify-start gap-1 border-0 bg-transparent px-3 py-2"
        >
          {change.files.map((f) => (
            <TabsTrigger
              key={f.name}
              value={f.name}
              title={f.name}
              className="max-w-full gap-1 rounded border border-transparent px-1.5 py-0.5 font-mono text-[11px] font-normal hover:text-foreground data-[state=active]:border-border data-[state=active]:bg-transparent"
            >
              <FileDiff className="size-3 shrink-0" />
              <span className="truncate">{f.name}</span>
              {f.before_hash === null && (
                <span className="text-allow">new</span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={picked} className="mt-0 border-t border-border/60">
          {file ? (
            <FilesDiff
              before={file.before_content}
              after={file.after_content}
            />
          ) : (
            <p className="px-3 py-2 text-muted-foreground">
              {stored.isError
                ? "The change's files could not be loaded."
                : "Loading the diff…"}
            </p>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
