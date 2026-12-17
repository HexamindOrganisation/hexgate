import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { RotateCcw } from "lucide-react";

import { ChangeCard } from "@/components/assistant/ChangeCard";
import { useComposerFlight } from "@/components/assistant/useComposerFlight";
import { Composer } from "@/components/chat/Composer";
import { GooFilter, ThinkingGoo } from "@/components/chat/ThinkingGoo";
import {
  useAssistant,
  type AssistantEditor,
  type AssistantMessage,
  type AssistantToolCall,
} from "@/lib/assistant";
import { focusComposer } from "@/lib/composer_drafts";
import { passComposerFocus, takeComposerFocus } from "@/lib/composer_focus";
import { prefersReducedMotion } from "@/lib/first_prompt_handoff";
import { nextFrame } from "@/lib/next_frame";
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
 *
 * `layout="wide"` is the big chat a blank project talks in before its first
 * file, its composer flown down from the centred prompt. Both layouts keep
 * the chat in one centred column, at most as wide as the big chat's: the
 * panel is narrower and fills it, and when the panel takes over from the
 * big chat, narrowing from its width, the chat starts where the big chat
 * left it and eases on to its end as it reflows (at once with reduced
 * motion), or stays there if the user had scrolled up to read.
 */
export function AssistantPane({
  projectId,
  editor,
  active = true,
  layout = "panel",
}: {
  projectId: string;
  /** What the editor holds, sent with each message. */
  editor: AssistantEditor;
  /** False while another tab shows: the pane stays mounted, so the draft in
   * the composer survives, but it is hidden and does not scroll. */
  active?: boolean;
  layout?: "panel" | "wide";
}) {
  const wide = layout === "wide";
  const { state, streaming, send, newChat } = useAssistant({ projectId });
  const transcriptRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  // The big chat's composer flies down from the centred prompt.
  const composerRef = useRef<HTMLDivElement>(null);
  useComposerFlight(composerRef, wide, projectId);
  // Typing carries on from the composer this one replaces: the centred
  // prompt's, or the big chat's when the panel takes over. Read once laid
  // out, after the one it replaces has left (in the same commit) and passed
  // the focus; leaving with the focus, this one passes it on in turn.
  useLayoutEffect(() => {
    const composer = composerRef.current;
    if (takeComposerFocus(projectId)) {
      focusComposer(composer?.querySelector("textarea"), projectId);
    }
    return () => {
      if (composer?.contains(document.activeElement))
        passComposerFocus(projectId);
    };
  }, [projectId]);
  // Once a turn has saved a change, the big chat's project has its first
  // file and the panel is about to take the chat over: the big chat holds
  // still rather than jump to what the change brought, and the panel eases
  // to it (toBottom) as it narrows. Only a change that arrived while this
  // big chat shows: one already in the chat (its file since deleted, the
  // project blank again) hands nothing over, and holding still for it would
  // stop the chat following replies for good. The count it starts from
  // drops with the chat (New chat), so a new first file still holds it.
  const changes = state.messages.filter((m) => m.turn?.change).length;
  const [changesBefore, setChangesBefore] = useState(changes);
  if (changes < changesBefore) setChangesBefore(changes);
  const handingOver = wide && changes > changesBefore;
  const handingOverRef = useRef(handingOver);
  useEffect(() => {
    handingOverRef.current = handingOver;
  }, [handingOver]);

  // Where the user left the transcript: hiding it (display: none) resets
  // its scroll position, so it is put back when the tab shows again.
  const scrollTopRef = useRef(0);
  // The distance to the bottom a scroll down is measured from: where the user
  // last moved up, or more if content landed below since. Kept across a scroll
  // down, so steps of a pixel or two add up; scroll anchoring leaves the gap
  // as it was.
  const gapRef = useRef(0);

  // The big chat handing the chat over to the panel (a blank project's first
  // file): it leaves where it stood, from the bottom, and whether it was
  // following; the panel, mounted in its place in the same commit, starts
  // there rather than at the chat's top, and eases on to the end (toBottom)
  // as it narrows, or stays put if the user had scrolled up to read.
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    if (!wide && el) {
      const spot = takeTranscriptSpot(projectId);
      if (spot) {
        el.scrollTop = Math.max(
          0,
          el.scrollHeight - el.clientHeight - spot.gap,
        );
        atBottomRef.current = spot.following;
        scrollTopRef.current = el.scrollTop;
        gapRef.current = spot.gap;
      }
    }
    return () => {
      if (wide && el && handingOverRef.current) {
        handTranscriptSpot(projectId, {
          gap: el.scrollHeight - el.scrollTop - el.clientHeight,
          following: atBottomRef.current,
        });
      }
    };
  }, [projectId, wide]);

  // Follow the answer as it streams, unless the user has scrolled up to read;
  // back on the tab, catch up with what streamed meanwhile.
  useEffect(() => {
    const el = transcriptRef.current;
    if (active && el && atBottomRef.current && !handingOver) toBottom(el);
  }, [state.messages, active, handingOver]);

  // Content that grows after its message, such as a change card's diff once
  // it loads, is followed too, unless the user has scrolled up to read. So is
  // the transcript itself shrinking under it: the classic banner unfolding
  // above it (a project blank again), the composer growing below.
  const contentRef = useRef<HTMLDivElement>(null);
  // The content div exists only once there is a message.
  const empty = state.messages.length === 0;
  useEffect(() => {
    const el = transcriptRef.current;
    const content = contentRef.current;
    if (!active || !el || !content || typeof ResizeObserver === "undefined")
      return;
    const observer = new ResizeObserver(() => {
      if (atBottomRef.current && !handingOverRef.current) toBottom(el);
    });
    observer.observe(content);
    observer.observe(el);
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
      {/* The one announcement of a running turn, for screen readers: always
          mounted, so only its text changes, once as the turn starts and once
          as it ends; "Thinking…" itself comes and goes at every pause. */}
      <p role="status" className="sr-only">
        {streaming ? "The assistant is thinking…" : ""}
      </p>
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
          // Fades in as the inspector enters, out as it leaves (index.css).
          <p
            data-chat-empty
            className="pt-6 text-center text-xs text-muted-foreground"
          >
            Ask about this project's policy, or ask for a change.
          </p>
        ) : (
          <div ref={contentRef} className="mx-auto w-full max-w-2xl space-y-4">
            {state.messages.map((m) => (
              <Message key={m.id} message={m} projectId={projectId} />
            ))}
          </div>
        )}
      </div>
      <div
        data-composer-bar
        className={cn("p-2", !wide && "border-t border-border")}
      >
        <div
          ref={composerRef}
          data-composer={wide ? "wide" : "panel"}
          className="mx-auto w-full max-w-2xl"
        >
          <Composer
            onSubmit={(text) => {
              // Show the sent message and its answer, even after scrolling up.
              atBottomRef.current = true;
              return send(text, editor);
            }}
            agentName="the assistant"
            disabled={streaming}
            // The project's draft, shared with the composer this one replaces
            // or that replaces it (the centred prompt, the big chat, the panel).
            draftKey={projectId}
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
    </div>
  );
}

/** How long the transcript eases to its end while the inspector enters; the
 * inspector's own reveal (PolicyPanes). */
const ENTER_SCROLL_MS = 600;

/** The ease of a transcript catching up while the inspector enters. */
const easeInOut = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;

/** Where the big chat left the transcript, by project, for the panel taking
 * it over: the distance from the bottom, and whether it followed new content.
 * Taken once; left untaken, it goes stale, so a later unrelated panel never
 * starts from it. */
interface TranscriptSpot {
  gap: number;
  following: boolean;
}
const SPOT_STALE_MS = 1500;
const spots = new Map<string, TranscriptSpot & { at: number }>();

function handTranscriptSpot(projectId: string, spot: TranscriptSpot): void {
  spots.set(projectId, { ...spot, at: performance.now() });
}

function takeTranscriptSpot(projectId: string): TranscriptSpot | null {
  const spot = spots.get(projectId);
  spots.delete(projectId);
  if (!spot || performance.now() - spot.at > SPOT_STALE_MS) return null;
  return { gap: spot.gap, following: spot.following };
}

/** Transcripts easing to their end, with when each started. */
const easing = new WeakMap<HTMLElement, number>();

/** Scrolls the transcript to its end: at once, but eased over the reveal
 * while the inspector enters (a blank project's first file), when the panel
 * takes the chat over, from where the big chat left it, and what arrived
 * with the file would otherwise jerk it up. The end is read again each
 * frame, as the narrowing column reflows the chat. At once with reduced
 * motion. */
function toBottom(el: HTMLElement) {
  if (!el.closest(".inspector-entering") || prefersReducedMotion()) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  if (easing.has(el)) return; // already easing; it reads the end each frame
  const start = el.scrollTop;
  const began = performance.now();
  easing.set(el, began);
  const frame = () => {
    const t = Math.min(1, (performance.now() - began) / ENTER_SCROLL_MS);
    const end = el.scrollHeight - el.clientHeight;
    el.scrollTop = start + (end - start) * easeInOut(t);
    if (t < 1 && el.isConnected) nextFrame(frame);
    else easing.delete(el);
  };
  nextFrame(frame);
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
      {/* pt-1: a first line of text or "Thinking…" (16px) centres on the
          24px avatar; a tool step, about as tall as the avatar, needs none.
          What sits just above "Thinking…" drops its space-y gap (a bottom
          margin, in Tailwind 4): the pause brings its own, inside what
          opens. */}
      <div
        className={cn(
          "min-w-0 flex-1 space-y-2 [&>:has(+.pg-reveal)]:mb-0!",
          !turn?.tools.length && "pt-1",
        )}
      >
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
    // The whole gap above it opens and closes with it: on an inner box, as the
    // grid item that closes to 0 can't shrink below its own padding.
    <div className="pg-reveal mb-0!" data-open={want && open}>
      <div>
        <div className={cn(below && "pt-3")}>
          <ThinkingGoo
            elapsed={formatElapsed(shown)}
            small
            // It shows at every pause: the pane announces the turn once.
            announce={false}
          />
        </div>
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
