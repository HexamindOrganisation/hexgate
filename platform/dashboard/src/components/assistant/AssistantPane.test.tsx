/**
 * AssistantPane tests: the model's text renders without links or remote
 * images, tool steps as plain text, and the composer holds a message while an
 * answer streams.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { resetAssistant } from "@/lib/assistant";
import { renderWithProviders } from "@/test/render";
import { sse, sseResponse } from "@/test/sse";
import { AssistantPane } from "./AssistantPane";

const EDITOR = { open_file: "policy.yaml", unsaved: ["caps/a.yaml"] };

/** Each turn answers the next response from `turns`; null keeps the turn
 * streaming. */
function stubTurns(turns: (Response | null)[]) {
  return vi.spyOn(window, "fetch").mockImplementation(async (input) => {
    if (String(input).endsWith("/assistant/token")) {
      return Response.json({ token: "t", expires_at: "x", can_write: true });
    }
    return turns.shift() ?? new Response(new ReadableStream());
  });
}

function turnBodies(fetch: ReturnType<typeof stubTurns>) {
  return fetch.mock.calls
    .filter(([u]) => String(u).endsWith("/turns"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

function transcriptOf(container: HTMLElement): HTMLElement {
  return container.querySelector(".overflow-y-auto") as HTMLElement;
}

/** jsdom lays nothing out: give the transcript a scrollable height. */
function stubSize(el: HTMLElement) {
  Object.defineProperty(el, "scrollHeight", { value: 1000 });
  Object.defineProperty(el, "clientHeight", { value: 100 });
}

/** The transcript, scrolled up to its top by the user. */
function scrolledUp(container: HTMLElement): HTMLElement {
  const el = transcriptOf(container);
  stubSize(el);
  // From the bottom, where a browser reports it first, up to the top.
  for (const top of [900, 0]) {
    el.scrollTop = top;
    fireEvent.scroll(el);
  }
  return el;
}

async function ask(text: string) {
  await userEvent.type(screen.getByRole("textbox"), `${text}{Enter}`);
}

afterEach(() => {
  resetAssistant();
  vi.restoreAllMocks();
});

describe("AssistantPane", () => {
  it("renders no link and no remote image from the model's text", async () => {
    const text =
      "See ![x](https://evil.test/a.png) [the docs](https://evil.test/d) " +
      'and <img src="https://evil.test/b.png"> **done**';
    stubTurns([
      sseResponse(
        { type: "TEXT_MESSAGE_START" },
        { type: "TEXT_MESSAGE_CONTENT", delta: text },
        { type: "RUN_FINISHED" },
      ),
    ]);
    const { container } = renderWithProviders(
      <AssistantPane projectId="p1" editor={EDITOR} />,
    );
    await ask("hi");
    // Markdown still renders; a link keeps its text.
    expect(await screen.findByText("done")).toBeInTheDocument();
    expect(screen.getByText(/the docs/)).toBeInTheDocument();
    // Raw HTML shows as text; nothing in the page points anywhere.
    expect(
      container.querySelector("[data-streamdown=strong]"),
    ).toHaveTextContent("done");
    expect(container.querySelector("a, img")).toBeNull();
    expect(container.querySelector("[src], [href], [srcset]")).toBeNull();
  });

  it("shows a tool step's arguments and result as plain text", async () => {
    stubTurns([
      sseResponse(
        { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "read" },
        { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '{"name":"a"}' },
        { type: "TOOL_CALL_END", toolCallId: "c1" },
        {
          type: "TOOL_CALL_RESULT",
          toolCallId: "c1",
          content: "**bold** ![i](https://evil.test/i.png)",
        },
        { type: "RUN_FINISHED" },
      ),
    ]);
    const { container } = renderWithProviders(
      <AssistantPane projectId="p1" editor={EDITOR} />,
    );
    await ask("read it");
    await waitFor(() =>
      expect(container.querySelector("summary")).toHaveTextContent(
        "read · done",
      ),
    );
    expect(screen.getByText('{"name":"a"}')).toBeInTheDocument();
    expect(
      screen.getByText("**bold** ![i](https://evil.test/i.png)"),
    ).toBeInTheDocument();
    expect(container.querySelector("img, strong")).toBeNull();
  });

  it("holds a message typed while an answer streams", async () => {
    const fetch = stubTurns([null]);
    renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
    await ask("first");
    await waitFor(() => expect(turnBodies(fetch)).toHaveLength(1));
    await ask("second");

    expect(screen.getByRole("textbox")).toHaveValue("second");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(turnBodies(fetch)).toEqual([
      { session_id: null, message: "first", editor: EDITOR },
    ]);
  });

  it("pins the view to the bottom when a message is sent", async () => {
    stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
    const { container } = renderWithProviders(
      <AssistantPane projectId="p1" editor={EDITOR} />,
    );
    const transcript = scrolledUp(container);
    await ask("hi");
    await waitFor(() => expect(transcript.scrollTop).toBe(1000));
  });

  it("eases to the bottom while the inspector enters, frame by frame", async () => {
    // Frames run by hand, at times set by hand.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const runFrames = (at: number) => {
      now = at;
      frames.splice(0).forEach((cb) => cb(at));
    };
    try {
      stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
      const { container } = renderWithProviders(
        <div className="inspector-entering">
          <AssistantPane projectId="p1" editor={EDITOR} />
        </div>,
      );
      const transcript = transcriptOf(container);
      stubSize(transcript);
      transcript.scrollTop = 0;
      await ask("hi");
      await waitFor(() => expect(frames.length).toBeGreaterThan(0));
      // A quarter of the way: still near the top (eased in).
      runFrames(150);
      const early = transcript.scrollTop;
      expect(early).toBeGreaterThan(0);
      expect(early).toBeLessThan(450);
      // Past half way: most of the way down (eased out).
      runFrames(450);
      expect(transcript.scrollTop).toBeGreaterThan(450);
      // Done: at the end, and no further frame asked for.
      runFrames(600);
      expect(transcript.scrollTop).toBe(900);
      expect(frames).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("neither shows nor scrolls while another tab is active", async () => {
    stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
    const { container, rerender } = renderWithProviders(
      <AssistantPane projectId="p1" editor={EDITOR} active={false} />,
    );
    const box = screen.getByRole("textbox", { hidden: true });
    expect(box).not.toBeVisible();
    const transcript = transcriptOf(container);
    stubSize(transcript);
    // A turn streams in while the pane is hidden: it does not scroll.
    fireEvent.change(box, { target: { value: "hi" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("hi")).toBeInTheDocument();
    expect(transcript.scrollTop).toBe(0);
    // Back on the tab, it catches up with the bottom.
    rerender(<AssistantPane projectId="p1" editor={EDITOR} />);
    expect(screen.getByRole("textbox")).toBeVisible();
    expect(transcript.scrollTop).toBe(1000);
  });

  describe("when content grows after the last token", () => {
    /** A fake ResizeObserver; `grow` sets the transcript's height and
     * reports the resize, as the browser does when a change card's diff
     * loads after the turn ended. */
    function observeResizes(transcript: HTMLElement) {
      let height = 1000;
      Object.defineProperty(transcript, "scrollHeight", {
        configurable: true,
        get: () => height,
      });
      Object.defineProperty(transcript, "clientHeight", { value: 100 });
      const callbacks: (() => void)[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: () => void) {
            callbacks.push(cb);
          }
          observe() {}
          disconnect() {}
        },
      );
      /** `report: false` changes the height before the browser reports it. */
      return (next: number, report = true) => {
        height = next;
        if (report) act(() => callbacks.forEach((cb) => cb()));
      };
    }

    const CHANGE_TURN = () =>
      sseResponse(
        {
          type: "CUSTOM",
          name: "change",
          value: {
            change_id: "chg_1",
            summary: "Lower the cap",
            files: [{ name: "a.yaml", before_hash: "h0", after_hash: "h1" }],
            checks: [{ id: "yaml", status: "pass" }],
          },
        },
        { type: "RUN_FINISHED" },
      );

    afterEach(() => vi.unstubAllGlobals());

    it("then the transcript stays at the bottom when it shrinks itself", async () => {
      // The classic banner unfolding above it (a project blank again):
      // nothing grows inside, the transcript's own box gets shorter.
      const observed: Element[] = [];
      let height = 1000;
      let client = 300;
      stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
      const { container } = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      const transcript = transcriptOf(container);
      Object.defineProperty(transcript, "scrollHeight", { get: () => height });
      Object.defineProperty(transcript, "clientHeight", { get: () => client });
      const callbacks: (() => void)[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: () => void) {
            callbacks.push(cb);
          }
          observe(el: Element) {
            observed.push(el);
          }
          disconnect() {}
        },
      );
      await ask("hi");
      await waitFor(() => expect(observed).toContain(transcript));
      transcript.scrollTop = 1000;
      // Shorter by the banner: the bottom moves down.
      height = 1040;
      client = 260;
      act(() => callbacks.forEach((cb) => cb()));
      expect(transcript.scrollTop).toBe(1040);
    });

    it("then the transcript follows it to the bottom", async () => {
      stubTurns([CHANGE_TURN()]);
      const { container } = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      const transcript = transcriptOf(container);
      const grow = observeResizes(transcript);
      await ask("lower it");
      await screen.findByText("Lower the cap");
      await waitFor(() => expect(transcript.scrollTop).toBe(1000));
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then a user who scrolled up stays where they are", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 0);
      grow(1400);
      expect(transcript.scrollTop).toBe(0);
    });

    /** The transcript at the bottom after a turn, its content still
     * reporting resizes. */
    async function atBottomAfterTurn() {
      stubTurns([CHANGE_TURN()]);
      const { container } = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      const transcript = transcriptOf(container);
      const grow = observeResizes(transcript);
      await ask("lower it");
      await screen.findByText("Lower the cap");
      await waitFor(() => expect(transcript.scrollTop).toBe(1000));
      // jsdom neither clamps scrollTop nor reports the scroll: the browser
      // stops at the bottom (1000 - 100) and does.
      scrollTo(transcript, 900);
      return { transcript, grow };
    }

    function scrollTo(transcript: HTMLElement, top: number) {
      transcript.scrollTop = top;
      fireEvent.scroll(transcript);
    }

    it("then a user who starts scrolling up stays where they are", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      // 30 px up, still close to the bottom; then a code block above is laid
      // out as it nears the viewport, and the content changes height.
      scrollTo(transcript, 870);
      grow(1003);
      expect(transcript.scrollTop).toBe(870);
    });

    it("then a scroll that keeps the distance to the bottom does not follow again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 870);
      // Content above grows by 40 px and the browser moves the view with it
      // (scroll anchoring): the distance to the bottom is unchanged.
      grow(1040);
      scrollTo(transcript, 910);
      grow(1050);
      expect(transcript.scrollTop).toBe(910);
    });

    it("then anchoring by a fraction of a pixel, at a browser zoom, does not follow again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 870);
      // Content above grows by 40.4 px; the height reads rounded to 40.
      grow(1040, false);
      scrollTo(transcript, 910.4);
      grow(1050);
      expect(transcript.scrollTop).toBe(910.4);
    });

    it("then a user who drags up slowly, under a pixel at a time, stays where they are", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      for (let top = 899.5; top >= 880; top -= 0.5) scrollTo(transcript, top);
      grow(1003);
      expect(transcript.scrollTop).toBe(880);
    });

    it("then it keeps following when content grows before its own scroll is reported", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      // A line lands, and the scroll event of the last follow arrives before
      // the next follow: scrollTop is unchanged, the gap is one line.
      grow(1016, false);
      fireEvent.scroll(transcript);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then it keeps following after an overscroll bounce at the bottom", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      // Safari scrolls past the bottom and springs back to it.
      for (const top of [940, 920, 900]) scrollTo(transcript, top);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then a user who scrolls down, still far from the bottom, stays where they are", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      scrollTo(transcript, 700);
      grow(1400);
      expect(transcript.scrollTop).toBe(700);
    });

    it("then a user whose content shrinks past the view is followed again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      // The content below shrinks past the view: the browser clamps it to
      // the new bottom.
      grow(550, false);
      scrollTo(transcript, 450);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then a scroll reported with scrollTop unchanged does not follow again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      // The content below shrinks before a late scroll event is reported.
      grow(700, false);
      fireEvent.scroll(transcript);
      grow(1400);
      expect(transcript.scrollTop).toBe(500);
    });

    it("then a user who scrolls down a pixel at a time is followed again within the zone", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      // A slow scrollbar drag: 1 px per event, down to 110 px from the bottom.
      for (let top = 501; top <= 790; top++) scrollTo(transcript, top);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then scroll anchoring after a scroll down and back up does not follow again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      scrollTo(transcript, 850);
      scrollTo(transcript, 820);
      // Content above grows by 40 px; the browser moves the view with it.
      grow(1040, false);
      scrollTo(transcript, 860);
      grow(1050);
      expect(transcript.scrollTop).toBe(860);
    });

    it("then a user who scrolls down after content landed below is followed again within the zone", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 800);
      // 50 px land below, reported with scrollTop unchanged.
      grow(1050, false);
      fireEvent.scroll(transcript);
      for (let top = 801; top <= 850; top++) scrollTo(transcript, top);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });

    it("then a user who scrolls back down near the bottom is followed again", async () => {
      const { transcript, grow } = await atBottomAfterTurn();
      scrollTo(transcript, 500);
      scrollTo(transcript, 850);
      grow(1400);
      expect(transcript.scrollTop).toBe(1400);
    });
  });

  it("gives a refused message back to the composer", async () => {
    stubTurns([new Response(null, { status: 422 })]);
    renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
    const long = "x".repeat(8001);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: long } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(
      await screen.findByText(/over 8 000 characters/),
    ).toBeInTheDocument();
    await waitFor(() => expect(box).toHaveValue(long));
  });

  it("keeps the composer empty once the answer streams", async () => {
    stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
    renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
    await ask("hello");
    expect(await screen.findByText("hello")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /New chat/ })).toBeEnabled(),
    );
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("returns to where the user was when the tab shows again", () => {
    stubTurns([]);
    const { container, rerender } = renderWithProviders(
      <AssistantPane projectId="p1" editor={EDITOR} />,
    );
    const transcript = transcriptOf(container);
    stubSize(transcript);
    // From the bottom, up to 300.
    for (const top of [900, 300]) {
      transcript.scrollTop = top;
      fireEvent.scroll(transcript);
    }
    rerender(<AssistantPane projectId="p1" editor={EDITOR} active={false} />);
    // The browser resets a hidden element's scroll position.
    transcript.scrollTop = 0;
    rerender(<AssistantPane projectId="p1" editor={EDITOR} />);
    expect(transcript.scrollTop).toBe(300);
  });

  it("keeps a message cancelled by New chat out of the composer", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/assistant/token")) {
        return Response.json({ token: "t", expires_at: "x", can_write: true });
      }
      // The turn never answers; New chat aborts it.
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    });
    renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
    await ask("never mind");
    await userEvent.click(screen.getByRole("button", { name: /New chat/ }));
    expect(screen.queryByText("never mind")).not.toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  describe("the big chat (a blank project)", () => {
    const CHANGE = {
      type: "CUSTOM",
      name: "change",
      value: {
        change_id: "chg_1",
        summary: "A first policy.yaml",
        files: [{ name: "policy.yaml", before_hash: null, after_hash: "h" }],
        checks: [],
      },
    };
    const say = (delta: string) => [
      { type: "TEXT_MESSAGE_START" },
      { type: "TEXT_MESSAGE_CONTENT", delta },
    ];

    /** Turns answer from `turns` in order, a turn's stream fed by hand when
     * it is a controller; anything else (the change card's read) is a 404. */
    function stubChat(turns: (Response | (() => Response))[]) {
      vi.spyOn(window, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/assistant/token")) {
          return Response.json({
            token: "t",
            expires_at: "x",
            can_write: true,
          });
        }
        if (url.endsWith("/turns")) {
          const next = turns.shift();
          return typeof next === "function"
            ? next()
            : (next ?? sseResponse({ type: "RUN_FINISHED" }));
        }
        return new Response("not found", { status: 404 });
      });
    }

    /** A turn's stream fed by hand. */
    function liveTurn() {
      const encoder = new TextEncoder();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
      const push = (...events: object[]) =>
        act(async () => {
          const frames = events.map((e) => `data: ${JSON.stringify(e)}\n\n`);
          controller.enqueue(encoder.encode(frames.join("")));
          await new Promise((r) => setTimeout(r, 0));
        });
      return { open: () => response, push };
    }

    const wide = () =>
      renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} layout="wide" />,
      );

    /** The first file written, then deleted: the big chat comes back with
     * that change still in the chat. */
    async function blankAgain() {
      const first = wide();
      await ask("write it");
      await screen.findByText("Saved.");
      first.unmount();
      return wide();
    }

    it("follows replies again once its first file is gone", async () => {
      stubChat([
        sseResponse(...say("Saved."), CHANGE, { type: "RUN_FINISHED" }),
        sseResponse(...say("Here."), { type: "RUN_FINISHED" }),
      ]);
      const { container } = await blankAgain();
      const el = transcriptOf(container);
      stubSize(el);
      el.scrollTop = 0;
      await ask("start over");
      await screen.findByText("Here.");
      // The old change hands nothing over: the reply is followed.
      expect(el.scrollTop).toBe(1000);
    });

    it("hands the panel taking over where it stood, from the bottom", async () => {
      // jsdom lays nothing out: every transcript 1000px tall in a 100px view.
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
        1000,
      );
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
        100,
      );
      const turn = liveTurn();
      stubChat([turn.open]);
      const { container, unmount } = wide();
      await ask("write it");
      // The user scrolls up to read, 300px from the bottom.
      const el = transcriptOf(container);
      for (const top of [900, 600]) {
        el.scrollTop = top;
        fireEvent.scroll(el);
      }
      // The first file: the big chat holds still, then the panel takes over.
      await turn.push(...say("Saved."), CHANGE);
      unmount();
      const panel = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      // Where the user was, and staying there: they were reading.
      expect(transcriptOf(panel.container).scrollTop).toBe(600);
    });

    it("goes to the end at once, not eased, with reduced motion", async () => {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (query: string) =>
          ({ matches: query.includes("reduce") }) as MediaQueryList,
      );
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
        1000,
      );
      stubChat([sseResponse(...say("Hi."), { type: "RUN_FINISHED" })]);
      const { container } = renderWithProviders(
        // As inside the inspector while it enters.
        <div className="inspector-entering">
          <AssistantPane projectId="p1" editor={EDITOR} />
        </div>,
      );
      await ask("hello");
      await screen.findByText("Hi.");
      expect(transcriptOf(container).scrollTop).toBe(1000);
    });

    it("holds still for a first file saved after a New chat", async () => {
      const turn = liveTurn();
      stubChat([
        sseResponse(...say("Saved."), CHANGE, { type: "RUN_FINISHED" }),
        turn.open,
      ]);
      const { container } = await blankAgain();
      await userEvent.click(screen.getByRole("button", { name: /New chat/ }));
      await ask("write it again");
      const el = transcriptOf(container);
      stubSize(el);
      el.scrollTop = 0;
      // A change in this chat, though the old one counted before New chat:
      // the panel takes it over, so the big chat holds still.
      await turn.push(...say("Saved again."), {
        ...CHANGE,
        value: { ...CHANGE.value, change_id: "chg_2" },
      });
      expect(screen.getByText("Saved again.")).toBeInTheDocument();
      expect(el.scrollTop).toBe(0);
    });
  });

  it("starts a new chat", async () => {
    stubTurns([sseResponse({ type: "RUN_FINISHED" })]);
    renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
    await ask("hello");
    expect(await screen.findByText("hello")).toBeInTheDocument();
    // The answer has finished, so the composer sends again.
    await userEvent.type(screen.getByRole("textbox"), "more");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: /New chat/ }));
    expect(screen.queryByText("hello")).not.toBeInTheDocument();
  });

  describe("while a turn is running", () => {
    beforeEach(() => {
      // The clock and the pane's tick only: user-event needs real timeouts.
      vi.useFakeTimers({
        toFake: [
          "Date",
          "setInterval",
          "clearInterval",
          "requestAnimationFrame",
          "cancelAnimationFrame",
        ],
      });
    });
    afterEach(() => vi.useRealTimers());

    /** A turn's stream fed by hand. */
    function liveTurn() {
      const encoder = new TextEncoder();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
      const push = (chunk: string) =>
        act(async () => {
          controller.enqueue(encoder.encode(chunk));
          // Let the reader take the chunk.
          await new Promise((r) => setTimeout(r, 0));
        });
      return { response, push, close: () => controller.close() };
    }

    const say = (delta: string) =>
      sse(
        { type: "TEXT_MESSAGE_START", messageId: "m" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta },
      );

    function elapsed(): string | null {
      return screen.queryByTestId("thinking-elapsed")?.textContent ?? null;
    }

    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

    /** What eases "Thinking…" open and closed. */
    const reveal = () => document.querySelector(".pg-reveal");

    /** It mounts closed, then eases open two frames later. */
    async function opened() {
      expect(reveal()).toHaveAttribute("data-open", "false");
      await wait(32);
      expect(reveal()).toHaveAttribute("data-open", "true");
    }

    /** It eases closed, then unmounts. */
    async function closes() {
      expect(reveal()).toHaveAttribute("data-open", "false");
      await waitFor(() =>
        expect(screen.queryByText("Thinking…")).not.toBeInTheDocument(),
      );
    }

    it("thinks from the start, with its time, until the first words", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      await ask("hi");
      expect(screen.getByText("Thinking…")).toBeInTheDocument();
      await opened();
      await wait(3000);
      expect(elapsed()).toBe("3s");
      await turn.push(say("Looking"));
      // Its time stays as it was while it closes.
      expect(elapsed()).toBe("3s");
      await closes();
    });

    it("counts on through events that show nothing new", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      await ask("hi");
      await opened();
      // A slow setup: RUN_STARTED comes alone, and changes nothing shown.
      await wait(2000);
      await turn.push(sse({ type: "RUN_STARTED", threadId: "s1" }));
      await wait(1000);
      expect(elapsed()).toBe("3s");
    });

    it("stays open through a save's arguments, counting on until its result", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      await ask("hi");
      // As the server streams a save: the step shows at its start; its
      // arguments come with its end once the model has written the file.
      await turn.push(
        say("Saving it") +
          sse({
            type: "TOOL_CALL_START",
            toolCallId: "c1",
            toolCallName: "apply_change",
          }),
      );
      await waitFor(() =>
        expect(screen.queryByText("Thinking…")).not.toBeInTheDocument(),
      );
      await wait(1000);
      await opened();
      await wait(6000);
      expect(elapsed()).toBe("7s");
      await turn.push(
        sse(
          { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "{}" },
          { type: "TOOL_CALL_END", toolCallId: "c1" },
          { type: "TEXT_MESSAGE_END", messageId: "m" },
        ),
      );
      // Still open, and still counting: nothing new is shown.
      expect(reveal()).toHaveAttribute("data-open", "true");
      await wait(2000);
      expect(elapsed()).toBe("9s");
      // The result changes the step's state: the turn has moved on.
      await turn.push(
        sse({ type: "TOOL_CALL_RESULT", toolCallId: "c1", content: "ok" }),
      );
      await closes();
    });

    it("thinks again under the text after a pause, until it moves on", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      await ask("hi");
      await turn.push(say("Looking at your files"));
      await waitFor(() =>
        expect(screen.queryByText("Thinking…")).not.toBeInTheDocument(),
      );
      await wait(999);
      expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
      await wait(1);
      expect(screen.getByText("Thinking…")).toBeInTheDocument();
      await opened();
      expect(elapsed()).toBe("1s");
      // Under the text already shown, its gap inside what opens.
      const text = screen.getByText("Looking at your files");
      expect(
        text.compareDocumentPosition(screen.getByText("Thinking…")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // jsdom lays nothing out: the classes stand in. The closing grid item
      // has no padding of its own; the text above drops its space-y margin.
      const item = reveal()?.firstElementChild as HTMLElement;
      expect(item.className).toBe("");
      expect(item.firstElementChild).toHaveClass("pt-3");
      expect(reveal()?.parentElement?.className).toContain(
        "[&>:has(+.pg-reveal)]:mb-0!",
      );
      // The server's pings are no progress: the time keeps counting.
      await turn.push(": ping\n\n");
      await wait(64_000);
      expect(elapsed()).toBe("1m 05s");
      await turn.push(
        sse({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "." }),
      );
      await closes();
    });

    it("announces a turn once, however many pauses it takes", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      // One live region, mounted before any turn, empty.
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("status")).toHaveTextContent("");
      await ask("hi");
      await turn.push(say("Looking"));
      await wait(1000);
      await opened();
      // "Thinking…" shows under the text, but isn't a live region of its own.
      expect(screen.getByText("Thinking…")).toBeInTheDocument();
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("status")).toHaveTextContent(
        "The assistant is thinking…",
      );
      await turn.push(sse({ type: "RUN_FINISHED" }));
      expect(screen.getByRole("status")).toHaveTextContent("");
    });

    it("centres a reply's first line on the avatar, and a tool step without padding", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      const { container } = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      await ask("hi");
      // jsdom lays nothing out: the class stands in for the measured offset.
      const column = () =>
        container.querySelector("[data-busy]")?.nextElementSibling;
      await turn.push(say("Looking"));
      expect(column()).toHaveClass("pt-1");
      await turn.push(
        sse({
          type: "TOOL_CALL_START",
          toolCallId: "c1",
          toolCallName: "list_policy_files",
        }),
      );
      expect(column()).not.toHaveClass("pt-1");
    });

    it("spins the avatar in the accent while the turn runs, and only then", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      const { container } = renderWithProviders(
        <AssistantPane projectId="p1" editor={EDITOR} />,
      );
      await ask("hi");
      const avatar = () => container.querySelector("[data-busy]");
      expect(avatar()).toHaveAttribute("data-busy", "true");
      expect(avatar()).toHaveClass("bg-primary");
      expect(avatar()?.querySelector(".pg-hex-spin")).not.toBeNull();
      await turn.push(say("Done") + sse({ type: "RUN_FINISHED" }));
      expect(avatar()).toHaveAttribute("data-busy", "false");
      expect(avatar()).toHaveClass("bg-action");
      expect(avatar()?.querySelector(".pg-hex-spin")).toBeNull();
    });

    it("closes when the turn ends", async () => {
      const turn = liveTurn();
      stubTurns([turn.response]);
      renderWithProviders(<AssistantPane projectId="p1" editor={EDITOR} />);
      await ask("hi");
      await turn.push(say("Done"));
      await wait(1000);
      await opened();
      await turn.push(sse({ type: "RUN_FINISHED" }));
      await closes();
      await wait(5000);
      expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    });
  });
});
