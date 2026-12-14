import { useLayoutEffect, useRef, useState } from "react";

import { Composer } from "@/components/chat/Composer";
import { useComposerFlight } from "@/components/assistant/useComposerFlight";
import {
  useAssistant,
  useAssistantConfig,
  type AssistantEditor,
} from "@/lib/assistant";
import { focusComposer, useComposerDraft } from "@/lib/composer_drafts";
import { passComposerFocus, takeComposerFocus } from "@/lib/composer_focus";
import { ENTRY_FILE } from "@/lib/file_tree";
import {
  handOffComposer,
  prefersReducedMotion,
} from "@/lib/first_prompt_handoff";
import { cn } from "@/lib/utils";

/** How long the prompt's other parts take to fade before the message leaves
 * and the big chat takes over; the fade's `duration-200` below. */
const LEAVE_MS = 200;

/** Requests a first policy often starts from; one click sends it. */
const FIRST_POLICY_STARTERS = [
  "Read-only for every role",
  "Support may refund orders up to 500",
  "Block a dangerous tool for everyone",
  "What is a policy?",
];

/** The Hexgate hexagon with a speech-bubble tail: the assistant's mark. */
function AssistantMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={className}>
      <path
        d="M16 2.5 27.5 9v14L16 29.5 4.5 23V9L16 2.5Z"
        className="fill-primary stroke-primary"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M23.6 25 29.5 30.5 20.6 27.2Z"
        className="fill-primary stroke-primary"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="16" cy="13.6" r="2.7" className="fill-primary-foreground" />
      <path
        d="M14.4 15.9 13.4 21.6h5.2l-1-5.7Z"
        className="fill-primary-foreground"
      />
    </svg>
  );
}

/**
 * The Policies page of a project with no policy file yet: one centred box to
 * ask the assistant for a first policy. The inspector stays hidden until a
 * first file exists.
 *
 * Sending first fades everything but the composer, then records the
 * composer's box and sends: the big chat replaces this, in the centre, its
 * composer flying down from there (AssistantPane). The chat lives in the
 * module store, so nothing is lost when this unmounts. The first file, the
 * assistant's or one written by hand ("write policy.yaml by hand", whose
 * panel composer flies from here too), brings the inspector in, the chat
 * carrying on in its Assistant tab. The project blank again in place (its
 * last tab closed, a New chat), this comes back: fading in, its composer
 * flying up from the panel's when it was there.
 */
export function FirstPolicyPrompt({
  projectId,
  editor,
  onWriteByHand,
  fadeIn = false,
}: {
  projectId: string;
  editor: AssistantEditor;
  /** Opens an empty policy.yaml, for a user who would rather type it. */
  onWriteByHand: () => void;
  /** Whether it fades in as it shows: when it replaces something on the
   * same project (the panel, the big chat), not on a load or a project
   * switch, where nothing on screen changes. Read once, as it shows. */
  fadeIn?: boolean;
}) {
  const [fadesIn] = useState(fadeIn);
  const { streaming, send } = useAssistant({ projectId });
  const [, setDraft] = useComposerDraft(projectId);
  // In read and write, the assistant saves a change itself once every check
  // passes (no review step); in read only, it drafts and the user saves.
  const canWrite = useAssistantConfig(projectId).data?.can_write ?? false;
  const composer = useRef<HTMLDivElement>(null);
  // Back from the panel (the project blank again in place, the inspector
  // widened away): its composer flies up to here, and the focus with it.
  useComposerFlight(composer, true, projectId);
  useLayoutEffect(() => {
    if (takeComposerFocus(projectId)) {
      focusComposer(composer.current?.querySelector("textarea"), projectId);
    }
  }, [projectId]);
  const [leaving, setLeaving] = useState(false);
  // Whether a first message is on its way, which hands the composer over
  // itself.
  const sending = useRef(false);

  // Leaving otherwise, as a first file made by hand brings the inspector in:
  // its panel's composer flies down from here too, and takes the focus if
  // this one had it.
  useLayoutEffect(() => {
    const box = composer.current;
    return () => {
      const card = box?.firstElementChild as HTMLElement | null;
      if (sending.current || !card) return;
      handOffComposer(card.getBoundingClientRect(), card, projectId);
      if (card.contains(document.activeElement)) passComposerFocus(projectId);
    };
  }, [projectId]);

  /** Fades the rest, records the composer's box, then sends `text`. */
  async function sendFirst(text: string): Promise<boolean> {
    sending.current = true;
    setLeaving(true);
    if (!prefersReducedMotion()) {
      await new Promise((resolve) => window.setTimeout(resolve, LEAVE_MS));
      const card = composer.current?.firstElementChild as HTMLElement | null;
      if (card) handOffComposer(card.getBoundingClientRect(), card, projectId);
    }
    // The big chat's composer takes over: typing carries on there, whether
    // this was typed or a starter clicked.
    passComposerFocus(projectId);
    const sent = await send(text, editor);
    if (!sent) {
      // Not sent. The text comes back in the project's draft, so whichever
      // composer shows has it: this one, or the big chat's when the message
      // had reached the chat before it failed (a refusal, a network error),
      // which has replaced this prompt already. A starter too, which never
      // was in the box. Something typed since stays.
      setDraft((now) => (now === "" ? text : now));
      // Ignored before reaching the chat (a turn still streams): the prompt
      // is still here, whole again. Gone, these touch nothing.
      takeComposerFocus(projectId);
      sending.current = false;
      setLeaving(false);
    }
    return sent;
  }

  // Everything but the composer fades in as the prompt shows (the composer
  // flies, when it comes back from the panel) and fades out as the message
  // leaves.
  const fades = cn(
    "transition-opacity duration-200 motion-reduce:transition-none",
    fadesIn && "pg-fade-in",
    leaving && "opacity-0",
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full max-w-xl flex-col items-center justify-center gap-4 px-6 py-10 text-center">
        <AssistantMark className={cn("size-12", fades)} />
        <h2 className={cn("text-2xl font-semibold", fades)}>
          Write your first policy
        </h2>
        <p className={cn("text-sm text-muted-foreground", fades)}>
          Say what your agents may do, in your own words. The assistant drafts
          the policy{" "}
          {canWrite
            ? "and saves it once every check passes."
            : "for you to save."}
        </p>
        <div ref={composer} className="w-full text-left">
          <Composer
            onSubmit={sendFirst}
            agentName="the assistant"
            disabled={streaming || leaving}
            // The project's draft: refused once the big chat has taken over,
            // the message comes back there.
            draftKey={projectId}
            identity={
              <span className="text-xs text-muted-foreground">
                The editor opens with your first file.
              </span>
            }
          />
        </div>
        <div className={cn("flex flex-wrap justify-center gap-2", fades)}>
          {FIRST_POLICY_STARTERS.map((starter) => (
            <button
              key={starter}
              type="button"
              disabled={streaming || leaving}
              onClick={() => void sendFirst(starter)}
              className="cursor-pointer rounded-full border border-border bg-card px-3 py-1.5 text-xs transition-colors hover:border-primary/60 disabled:cursor-default disabled:opacity-50"
            >
              {starter}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onWriteByHand}
          className={cn(
            "cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            fades,
          )}
        >
          or write <span className="font-mono">{ENTRY_FILE}</span> by hand
        </button>
      </div>
    </div>
  );
}
