import { afterEach, describe, expect, it, vi } from "vitest";

import {
  composerLanded,
  composerTakingOff,
  handOffComposer,
  handOffComposerOf,
  onComposerLanded,
  takeComposerHandoff,
} from "./first_prompt_handoff";

const BOX = new DOMRect(100, 400, 640, 120);

function composer(): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML =
    '<textarea placeholder="Message the assistant…"></textarea><button aria-label="Send"></button>';
  return el;
}

afterEach(() => {
  vi.restoreAllMocks();
  takeComposerHandoff("p1");
});

describe("the composer handoff", () => {
  it("gives the recorded box and a copy of the composer, once", () => {
    const el = composer();
    handOffComposer(BOX, el, "p1");
    const taken = takeComposerHandoff("p1");
    expect(taken?.rect).toBe(BOX);
    // A copy, so the centred prompt unmounting takes nothing from it.
    expect(taken?.look).not.toBe(el);
    expect(
      taken?.look.querySelector("textarea")?.getAttribute("placeholder"),
    ).toBe("Message the assistant…");
    expect(takeComposerHandoff("p1")).toBeNull();
  });

  it("gives nothing to another project's composer", () => {
    // A project switch replaces the page: its composer flies from nowhere.
    handOffComposer(BOX, composer(), "p1");
    expect(takeComposerHandoff("p2")).toBeNull();
    // Taken, even by the wrong one: nothing left for later either.
    expect(takeComposerHandoff("p1")).toBeNull();
  });

  it("records a composer where it stands, and nothing for one gone", () => {
    const el = composer();
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(BOX);
    handOffComposerOf(el, "p1");
    expect(takeComposerHandoff("p1")?.rect).toBe(BOX);
    handOffComposerOf(null, "p1");
    expect(takeComposerHandoff("p1")).toBeNull();
  });

  it("gives nothing when nothing was recorded", () => {
    expect(takeComposerHandoff("p1")).toBeNull();
  });

  it("drops what was left untaken too long", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    handOffComposer(BOX, composer(), "p1");
    now.mockReturnValue(1000 + 1600);
    expect(takeComposerHandoff("p1")).toBeNull();
  });
});

describe("waiting for the composer to land", () => {
  afterEach(() => composerLanded());

  it("runs at once when no composer flies", () => {
    const run = vi.fn();
    onComposerLanded(run);
    expect(run).toHaveBeenCalledOnce();
  });

  it("waits while one flies, and runs once it lands", () => {
    composerTakingOff();
    const run = vi.fn();
    const dropped = vi.fn();
    onComposerLanded(run);
    onComposerLanded(dropped)();
    expect(run).not.toHaveBeenCalled();
    composerLanded();
    expect(run).toHaveBeenCalledOnce();
    // A cancelled wait never runs.
    expect(dropped).not.toHaveBeenCalled();
  });
});
