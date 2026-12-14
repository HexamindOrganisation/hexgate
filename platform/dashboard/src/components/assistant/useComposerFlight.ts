import { useLayoutEffect, useRef, type RefObject } from "react";

import {
  composerLanded,
  composerTakingOff,
  prefersReducedMotion,
  takeComposerHandoff,
  type ComposerHandoff,
} from "@/lib/first_prompt_handoff";

const FLIGHT_MS = 450;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

type Box = { left: number; top: number; width: number; height: number };

const px = (b: Box): Keyframe => ({
  left: `${b.left}px`,
  top: `${b.top}px`,
  width: `${b.width}px`,
  height: `${b.height}px`,
});

/** A copy of a composer, laid over the stand-in's whole box: it reflows as
 * the box resizes rather than scaling, so its text never stretches. */
function layer(look: HTMLElement): HTMLElement {
  const copy = look.cloneNode(true) as HTMLElement;
  Object.assign(copy.style, {
    position: "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    margin: "0",
    boxSizing: "border-box",
  });
  return copy;
}

/**
 * Flies the composer inside `wrapper` from where the blank project's centred
 * prompt left its own (`takeComposerHandoff`) down to its place: the big
 * chat's on a first message (`enabled`), or the inspector panel's when the
 * panel enters (inside `.inspector-entering`) because a first file was made
 * by hand. The real composer flies, so it keeps the focus, its caret and what
 * is typed in it on the way; a copy of the centred one rides over it and
 * fades out early. What waits for it to land (`onComposerLanded`) waits.
 * Nothing happens with nothing handed over, with reduced motion, or where
 * the Web Animations API is missing.
 */
export function useComposerFlight(
  wrapper: RefObject<HTMLElement | null>,
  enabled: boolean,
  projectId: string,
) {
  // What the handoff gave, kept until the flight lands: React's StrictMode
  // runs the effect, cleans it up and runs it again at once, and the second
  // run must fly from what the first took.
  const pending = useRef<ComposerHandoff | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (!enabled && !wrapper.current?.closest(".inspector-entering")) return;
    if (pending.current === undefined)
      pending.current = takeComposerHandoff(projectId);
    const from = pending.current;
    const target = wrapper.current?.firstElementChild as HTMLElement | null;
    if (!from || !target || prefersReducedMotion()) return;
    if (typeof target.animate !== "function") return;

    const now = target.getBoundingClientRect();
    const end: Box = {
      left: now.left,
      top: now.top,
      width: now.width,
      height: now.height,
    };

    // The copy of the centred composer, over the real one.
    const ghost = document.createElement("div");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    ghost.className = "pointer-events-none fixed z-50";
    Object.assign(ghost.style, px(from.rect));
    const leaving = layer(from.look);
    ghost.append(leaving);
    document.body.append(ghost);

    // The real composer leaves the flow for the flight, fixed over the page,
    // its slot held at its size so the chat above doesn't move.
    const slot = wrapper.current!;
    slot.style.setProperty("height", `${end.height}px`);
    const FLYING = ["position", "z-index", "margin", "box-sizing"] as const;
    target.style.setProperty("position", "fixed");
    target.style.setProperty("z-index", "40");
    target.style.setProperty("margin", "0");
    target.style.setProperty("box-sizing", "border-box");

    const timing = {
      duration: FLIGHT_MS,
      easing: EASE,
      fill: "forwards",
    } as const;
    const path = [px(from.rect), px(end)];
    composerTakingOff();
    const flight = target.animate(path, timing);
    const ride = ghost.animate(path, timing);
    leaving.animate(
      [{ opacity: 1 }, { opacity: 0, offset: 0.6 }, { opacity: 0 }],
      timing,
    );
    // Back in the flow where it landed.
    const land = () => {
      ghost.remove();
      ride.cancel();
      flight.cancel();
      for (const p of FLYING) target.style.removeProperty(p);
      slot.style.removeProperty("height");
      composerLanded();
    };
    flight.onfinish = () => {
      pending.current = null;
      land();
    };
    // Cut short (an unmount, or StrictMode's rerun, which flies again from
    // what was kept): the copy goes, the composer is back in its place.
    return () => {
      flight.onfinish = null;
      land();
    };
  }, [wrapper, enabled, projectId]);
}
