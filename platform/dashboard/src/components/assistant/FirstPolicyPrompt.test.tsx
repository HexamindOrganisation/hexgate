/**
 * FirstPolicyPrompt: leaving without a message (a first file made by hand),
 * it hands its composer over, for the inspector panel's to fly down from
 * there, and passes the focus only if it had it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { resetAssistant } from "@/lib/assistant";
import { takeComposerFocus } from "@/lib/composer_focus";
import { takeComposerHandoff } from "@/lib/first_prompt_handoff";
import { renderWithProviders } from "@/test/render";
import { FirstPolicyPrompt } from "./FirstPolicyPrompt";

const EDITOR = { open_file: null, unsaved: [] };

function renderPrompt() {
  return renderWithProviders(
    <FirstPolicyPrompt
      projectId="p1"
      editor={EDITOR}
      onWriteByHand={() => {}}
    />,
  );
}

describe("FirstPolicyPrompt leaving without a message", () => {
  afterEach(() => {
    takeComposerHandoff("p1");
    resetAssistant();
  });

  it("hands its composer over, and the focus when it had it", async () => {
    const { unmount } = renderPrompt();
    screen.getByLabelText("Message the agent").focus();
    unmount();
    expect(
      takeComposerHandoff("p1")?.look.querySelector("textarea"),
    ).not.toBeNull();
    expect(takeComposerFocus("p1")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("keeps the focus where it is when it didn't have it", async () => {
    const { unmount } = renderPrompt();
    unmount();
    expect(takeComposerHandoff("p1")).not.toBeNull();
    expect(takeComposerFocus("p1")).toBe(false);
  });
});

describe("FirstPolicyPrompt sending its first message", () => {
  // The previous test's prompt, unmounted after it, hands its composer over.
  beforeEach(() => {
    takeComposerHandoff("p1");
  });

  afterEach(() => {
    takeComposerHandoff("p1");
    resetAssistant();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The token route refuses: the assistant is off for the organization. */
  function refuse() {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({ detail: { code: "assistant_off" } }, { status: 403 }),
    );
  }

  it("comes back whole, and keeps the focus, when the message is refused", async () => {
    refuse();
    renderPrompt();
    await userEvent.type(
      screen.getByLabelText("Message the agent"),
      "hi{Enter}",
    );
    // The rest faded as the message left, and shows again.
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Write your first policy" })
          .className,
      ).not.toContain("opacity-0"),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The focus handed to the big chat is taken back: nothing takes it later.
    expect(takeComposerFocus("p1")).toBe(false);
  });

  it("gives a refused starter back, unless something is typed in the box", async () => {
    refuse();
    renderPrompt();
    const box = screen.getByLabelText("Message the agent");
    // Typed, not sent: a refused starter leaves it as it is.
    await userEvent.type(box, "mine");
    await userEvent.click(
      screen.getByRole("button", { name: "Read-only for every role" }),
    );
    // The rest fades as the message leaves, and shows again once refused.
    const heading = screen.getByRole("heading", {
      name: "Write your first policy",
    });
    expect(heading.className).toContain("opacity-0");
    await waitFor(() => expect(heading.className).not.toContain("opacity-0"));
    expect(box).toHaveValue("mine");
    // An empty box gets the starter's text back.
    await userEvent.clear(box);
    await userEvent.click(
      screen.getByRole("button", { name: "Read-only for every role" }),
    );
    await waitFor(() => expect(box).not.toHaveValue(""));
    expect((box as HTMLTextAreaElement).value).toMatch(/read/i);
  });

  it("hands nothing over when it leaves while its message is on its way", async () => {
    refuse();
    const { unmount } = renderPrompt();
    await userEvent.type(
      screen.getByLabelText("Message the agent"),
      "hi{Enter}",
    );
    // Gone during the fade, before it could record where it stood.
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(takeComposerHandoff("p1")).toBeNull();
  });

  it("hands nothing to fly with reduced motion", async () => {
    vi.stubGlobal(
      "matchMedia",
      () => ({ matches: true }) as unknown as MediaQueryList,
    );
    refuse();
    renderPrompt();
    await userEvent.type(
      screen.getByLabelText("Message the agent"),
      "hi{Enter}",
    );
    await waitFor(() => expect(vi.mocked(window.fetch)).toHaveBeenCalled());
    expect(takeComposerHandoff("p1")).toBeNull();
  });
});
