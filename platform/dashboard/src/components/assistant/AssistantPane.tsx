import { memo, useEffect, useRef, useState } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { RotateCcw } from "lucide-react";

import { ChangeCard } from "@/components/assistant/ChangeCard";
import { Composer } from "@/components/chat/Composer";
import { GooFilter, ThinkingGoo } from "@/components/chat/ThinkingGoo";
import {
  useAssistant,
  type AssistantEditor,
  type AssistantMessage,
  type AssistantToolCall,
} from "@/lib/assistant";
import { cn } from "@/lib/utils";

/** The model's text quotes policy files and audit values, which anyone with
 * write access to them controls, so it must not make the browser fetch
 * anything or offer a link to click. Raw HTML is left out (it then shows as
 * text), and the two elements markdown itself can point elsewhere with are
 * dropped, a link's text kept. */
const REHYPE_PLUGINS = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== "raw")
  .map(([, plugin]) => plugin);
const DISALLOWED = ["a", "img"];

/**
 * The Assistant tab: the chat with the policy assistant about this project,
 * its tool steps, and the composer. The chat lives in the module store
 * (lib/assistant.ts), so it survives this pane being unmounted.
 */
export function AssistantPane({
  projectId,
  editor,
  active = true,
}: {
  projectId: string;
  /** What the editor holds, sent with each message. */
  editor: AssistantEditor;
  /** False while another tab shows: the pane stays mounted, so the draft in
   * the composer survives, but it is hidden and does not scroll. */
  active?: boolean;
}) {
  const { state, streaming, send, newChat } = useAssistant({ projectId });
  const transcriptRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  // Where the user left the transcript: hiding it (display: none) resets
  // its scroll position, so it is put back when the tab shows again.
  const scrollTopRef = useRef(0);
  // The distance to the bottom a scroll down is measured from: where the user
  // last moved up, or more if content landed below since. Kept across a scroll
  // down, so steps of a pixel or two add up; scroll anchoring leaves the gap
  // as it was.
  const gapRef = useRef(0);

  // Follow the answer as it streams, unless the user has scrolled up to read;
  // back on the tab, catch up with what streamed meanwhile.
  useEffect(() => {
    const el = transcriptRef.current;
    if (active && el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [state.messages, active]);

  // Content that grows after its message, such as a change card's diff once
  // it loads, is followed too, unless the user has scrolled up to read.
  const contentRef = useRef<HTMLDivElement>(null);
  // The content div exists only once there is a message.
  const empty = state.messages.length === 0;
  useEffect(() => {
    const el = transcriptRef.current;
    const content = contentRef.current;
    if (!active || !el || !content || typeof ResizeObserver === "undefined")
      return;
    const observer = new ResizeObserver(() => {
      if (atBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [active, empty]);

  // Back on the tab after scrolling up: return to where the user was.
  useEffect(() => {
    const el = transcriptRef.current;
    if (active && el && !atBottomRef.current)
      el.scrollTop = scrollTopRef.current;
  }, [active]);

  return (
    <div className="h-full flex flex-col" hidden={!active}>
      {/* The thinking dots' filter: only the playground declared it. */}
      <GooFilter />
      <div
        ref={transcriptRef}
        onScroll={(e) => {
          if (!active) return;
          const el = e.currentTarget;
          const now = {
            top: el.scrollTop,
            // Negative past the bottom, in Safari's overscroll bounce.
            gap: el.scrollHeight - el.scrollTop - el.clientHeight,
          };
          const last = { top: scrollTopRef.current, gap: gapRef.current };
          atBottomRef.current = follows(atBottomRef.current, last, now);
          scrollTopRef.current = now.top;
          gapRef.current =
            now.top < last.top ? now.gap : Math.max(last.gap, now.gap);
        }}
        className="flex-1 overflow-y-auto scrollbar-thin px-3 py-3"
      >
        {empty ? (
          <p className="pt-6 text-center text-xs text-muted-foreground">
            Ask about this project's policy, or ask for a change.
          </p>
        ) : (
          <div ref={contentRef} className="space-y-4">
            {state.messages.map((m) => (
              <Message key={m.id} message={m} projectId={projectId} />
            ))}
          </div>
        )}
      </div>
      <div className="border-t border-border p-2">
        <Composer
          onSubmit={(text) => {
            // Show the sent message and its answer, even after scrolling up.
            atBottomRef.current = true;
            return send(text, editor);
          }}
          agentName="the assistant"
          disabled={streaming}
          identity={
            <button
              type="button"
              onClick={newChat}
              disabled={state.messages.length === 0}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              <RotateCcw className="size-3" />
              New chat
            </button>
          }
        />
      </div>
    </div>
  );
}

/** How close to the bottom, in px, a user scrolling down is followed again. */
const FOLLOW_PX = 120;
/** Rounding slack, in px, within which the transcript is at its bottom. */
const BOTTOM_PX = 2;

/** A scroll position: `top` is scrollTop, `gap` the distance left to the
 * bottom. */
interface ScrollPos {
  top: number;
  gap: number;
}

/**
 * Whether the transcript follows new content after a scroll from `last` to
 * `now`. It is read from scrollTop, never from a growing gap, which only
 * means content landed below:
 * - moving up, away from the bottom, stops following at once, so content
 *   that changes height as the user starts up (a code block laid out as it
 *   nears the view) cannot pull them back down;
 * - being at the bottom follows, also when the browser clamps the view
 *   there after content below shrinks;
 * - moving down, by more than BOTTOM_PX since `last.gap` (the gap the scroll
 *   down started from), follows within FOLLOW_PX of the bottom.
 * Anything else changes nothing: content growing below before the follow's
 * own scroll event arrives (scrollTop unchanged), and the browser's scroll
 * anchoring when content above grows (scrollTop and the height move
 * together, the gap unchanged up to rounding, hence BOTTOM_PX).
 */
function follows(following: boolean, last: ScrollPos, now: ScrollPos): boolean {
  if (now.top < last.top && now.gap > BOTTOM_PX) return false;
  if (now.gap <= BOTTOM_PX) return true;
  if (now.top > last.top && now.gap < last.gap - BOTTOM_PX)
    return now.gap < FOLLOW_PX;
  return following;
}

/** Memoised: a streamed token re-renders only the turn it lands in. */
const Message = memo(function Message({
  message,
  projectId,
}: {
  message: AssistantMessage;
  projectId: string;
}) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl bg-primary/15 px-3 py-2 text-xs whitespace-pre-wrap">
          {message.content}
        </div>
      </div>
    );
  }
  const turn = message.turn;
  return (
    <div className="flex items-start gap-2">
      <AssistantAvatar busy={!!turn?.streaming} />
      {/* pt-1: the first line (16px) centres on the 24px avatar. */}
      <div className="min-w-0 flex-1 space-y-2 pt-1">
        {turn?.tools.map((t) => (
          <ToolStep key={t.id} call={t} />
        ))}
        {message.content && (
          <div className="prose prose-sm prose-invert max-w-none text-xs">
            <Streamdown
              parseIncompleteMarkdown
              rehypePlugins={REHYPE_PLUGINS}
              disallowedElements={DISALLOWED}
              unwrapDisallowed
            >
              {message.content}
            </Streamdown>
          </div>
        )}
        {turn?.change && (
          <ChangeCard projectId={projectId} change={turn.change} />
        )}
        {turn && (
          <Pause
            streaming={turn.streaming}
            since={turn.activeAt}
            started={!!message.content}
            below={!!message.content || turn.tools.length > 0 || !!turn.change}
          />
        )}
        {turn?.error && <p className="text-xs text-deny">{turn.error}</p>}
      </div>
    </div>
  );
});

/** Lucide's hexagon, drawn by hand so a segment can run along it. */
const HEXAGON =
  "M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z";

/** The assistant's avatar. While its turn runs it takes the theme's accent,
 * and a segment runs round the hexagon, a spinner of its shape, over the
 * hexagon dimmed as its track. */
function AssistantAvatar({ busy }: { busy: boolean }) {
  return (
    <span
      className={cn(
        "grid size-6 shrink-0 place-items-center rounded-lg transition-colors duration-500",
        busy
          ? "bg-primary text-primary-foreground"
          : "bg-action text-action-foreground",
      )}
      data-busy={busy}
    >
      <svg
        viewBox="0 0 24 24"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path
          d={HEXAGON}
          className={cn(
            "transition-opacity duration-500",
            busy && "opacity-30",
          )}
        />
        {busy && <path d={HEXAGON} pathLength={100} className="pg-hex-spin" />}
      </svg>
    </span>
  );
}

/** How long a running turn may show nothing new, once it has started
 * answering, before "Thinking…" comes back under its text. */
const PAUSE_MS = 1000;
/** How long "Thinking…" takes to open or close (`.pg-reveal` in index.css). */
const REVEAL_MS = 280;

/** "7s", then "1m 05s". */
function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** "Thinking…" and how long the turn has shown nothing new: from the start
 * until its first words, then again after each pause of `PAUSE_MS` (a tool
 * that runs, the model thinking between two sentences). It opens and closes
 * smoothly, so it stays mounted while it closes, its time frozen. `below`:
 * under something already shown, so it brings its own gap, inside what
 * opens. A component of its own, so its clock re-renders only itself. */
function Pause({
  streaming,
  since,
  started,
  below,
}: {
  streaming: boolean;
  since: number;
  started: boolean;
  below: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [streaming]);
  const quiet = Math.max(0, now - since);
  const want = streaming && (!started || quiet >= PAUSE_MS);

  // Mounted from the moment it is wanted until it has finished closing; the
  // time it shows is the last one while wanted.
  const [mounted, setMounted] = useState(want);
  const [shown, setShown] = useState(quiet);
  if (want && !mounted) setMounted(true);
  if (want && shown !== quiet) setShown(quiet);

  // Opens a frame after mounting, so it starts closed and eases open.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (want) {
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setOpen(true));
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    const closing = setTimeout(() => {
      setOpen(false);
      setMounted(false);
    }, REVEAL_MS);
    return () => clearTimeout(closing);
  }, [want]);

  if (!mounted) return null;
  return (
    <div className="pg-reveal mt-0!" data-open={want && open}>
      <div className={cn(below && "pt-1")}>
        <ThinkingGoo elapsed={formatElapsed(shown)} small />
      </div>
    </div>
  );
}

const STATE_LABEL: Record<AssistantToolCall["state"], string> = {
  started: "running",
  completed: "done",
  failed: "failed",
};

/** One tool call, its arguments and result as plain text: they carry file
 * contents and audit values, never markdown to render. */
const ToolStep = memo(function ToolStep({ call }: { call: AssistantToolCall }) {
  return (
    <details className="rounded border border-border bg-muted/30 text-[11px]">
      <summary className="cursor-pointer px-2 py-1 font-mono">
        {call.name}{" "}
        <span
          className={cn(
            "text-muted-foreground",
            call.state === "failed" && "text-deny",
          )}
        >
          · {STATE_LABEL[call.state]}
        </span>
      </summary>
      {call.argsText && <ToolText label="Arguments" text={call.argsText} />}
      {call.outputSummary && (
        <ToolText label="Result" text={call.outputSummary} />
      )}
    </details>
  );
});

function ToolText({ label, text }: { label: string; text: string }) {
  return (
    <div className="border-t border-border/60 px-2 py-1">
      <p className="text-muted-foreground">{label}</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono">
        {text}
      </pre>
    </div>
  );
}
