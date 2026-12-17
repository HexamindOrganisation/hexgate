/**
 * useComposerFlight: the real composer flies, fixed over the page, so it
 * keeps the focus on the way; a copy of the centred one rides over it, and
 * both are gone, the composer back in its place, once it lands.
 */
import { StrictMode, useRef } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handOffComposer,
  onComposerLanded,
  takeComposerHandoff,
} from "@/lib/first_prompt_handoff";
import { useComposerFlight } from "./useComposerFlight";

type FakeAnimation = { cancel: () => void; onfinish: (() => void) | null };

function Big() {
  const wrapper = useRef<HTMLDivElement>(null);
  useComposerFlight(wrapper, true, "p1");
  return (
    <div ref={wrapper}>
      <div data-testid="card">
        <textarea aria-label="box" />
      </div>
    </div>
  );
}

describe("useComposerFlight", () => {
  let flights: FakeAnimation[];

  beforeEach(() => {
    flights = [];
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
    } as MediaQueryList);
    HTMLElement.prototype.animate = vi.fn(function () {
      const a: FakeAnimation = { cancel: vi.fn(), onfinish: null };
      flights.push(a);
      return a as unknown as Animation;
    });
  });

  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
    vi.restoreAllMocks();
    takeComposerHandoff("p1");
  });

  function handOff() {
    const centred = document.createElement("div");
    centred.textContent = "centred";
    handOffComposer(new DOMRect(100, 200, 500, 90), centred, "p1");
  }

  it("flies the real composer, focus kept, under a copy of the centred one", () => {
    handOff();
    render(<Big />);
    const card = screen.getByTestId("card");
    screen.getByLabelText("box").focus();
    expect(card.style.position).toBe("fixed");
    expect(card.parentElement!.style.height).not.toBe("");
    const copy = document.body.querySelector("body > div.fixed.z-50");
    expect(copy?.textContent).toBe("centred");
    expect(screen.getByLabelText("box")).toHaveFocus();

    // Landed: back in the flow, the copy gone, still focused.
    act(() => flights[0].onfinish?.());
    expect(card.style.position).toBe("");
    expect(card.parentElement!.style.height).toBe("");
    expect(document.body.querySelector("body > div.fixed.z-50")).toBeNull();
    expect(screen.getByLabelText("box")).toHaveFocus();
  });

  it("flies from what it took when StrictMode runs it twice", () => {
    handOff();
    render(
      <StrictMode>
        <Big />
      </StrictMode>,
    );
    // The second run flies again from the handoff the first one kept.
    expect(screen.getByTestId("card").style.position).toBe("fixed");
    expect(document.body.querySelector("body > div.fixed.z-50")).not.toBeNull();
  });

  it("puts everything back when cut short", () => {
    handOff();
    const { unmount } = render(<Big />);
    const card = screen.getByTestId("card");
    unmount();
    expect(card.style.position).toBe("");
    expect(document.body.querySelector("body > div.fixed.z-50")).toBeNull();
  });

  it("flies the panel's composer as the inspector enters, and holds what waits for it", () => {
    function Panel() {
      const wrapper = useRef<HTMLDivElement>(null);
      useComposerFlight(wrapper, false, "p1");
      return (
        <div ref={wrapper}>
          <div data-testid="card" />
        </div>
      );
    }
    handOff();
    render(
      <div className="inspector-entering">
        <Panel />
      </div>,
    );
    expect(screen.getByTestId("card").style.position).toBe("fixed");
    const narrow = vi.fn();
    onComposerLanded(narrow);
    expect(narrow).not.toHaveBeenCalled();
    act(() => flights[0].onfinish?.());
    expect(narrow).toHaveBeenCalledOnce();
  });

  it("doesn't fly the panel's composer outside the inspector's entrance", () => {
    function Panel() {
      const wrapper = useRef<HTMLDivElement>(null);
      useComposerFlight(wrapper, false, "p1");
      return (
        <div ref={wrapper}>
          <div data-testid="card" />
        </div>
      );
    }
    handOff();
    render(<Panel />);
    expect(screen.getByTestId("card").style.position).toBe("");
  });

  it("stays put with nothing handed over", () => {
    render(<Big />);
    expect(screen.getByTestId("card").style.position).toBe("");
    expect(HTMLElement.prototype.animate).not.toHaveBeenCalled();
  });
});
