import { memo, useEffect, useRef } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { Hexagon, RotateCcw } from "lucide-react";

import { ChangeCard } from "@/components/assistant/ChangeCard";
import { Composer } from "@/components/chat/Composer";
import { ThinkingGoo } from "@/components/chat/ThinkingGoo";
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
      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-lg bg-action text-action-foreground">
        <Hexagon className="size-3" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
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
        {turn?.streaming && !message.content && <ThinkingGoo />}
        {turn?.error && <p className="text-xs text-deny">{turn.error}</p>}
      </div>
    </div>
  );
});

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
