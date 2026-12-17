/**
 * EditorPane tests — the load-bearing bits: the unsaved badge, and that a
 * failed Save (the server's 422 invalid / 409 breaks-resolution) surfaces
 * inline in the diagnostics bar, not just as a transient toast.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { PolicyFileRead, PolicyLint } from "@/lib/api";
import { EditorPane } from "./EditorPane";
import { renderWithProviders } from "@/test/render";

function file(name: string, content: string): PolicyFileRead {
  return {
    name,
    content,
    content_hash: "h",
    text_hash: "t",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

const FILES = [file("policy.yaml", "tools: {}\n")];
const noop = () => undefined;

afterEach(() => vi.restoreAllMocks());

function stubStatus(status: number, detail: unknown) {
  vi.spyOn(window, "fetch").mockImplementation(async () =>
    status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(detail), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
  );
}

function renderPane(drafts: Record<string, string> = {}) {
  return renderWithProviders(
    <EditorPane
      projectId="p1"
      name="policy.yaml"
      files={FILES}
      lints={[]}
      canManage
      onDraftChange={noop}
      drafts={drafts}
      onPersist={noop}
    />,
  );
}

describe("EditorPane", () => {
  it("takes its unsaved overlay back from the inspector when it goes", () => {
    // An agent's tab opening in its place: the inspector must not keep
    // previewing a buffer no longer on screen, or no longer in the project.
    const onDraftChange = vi.fn();
    const { unmount } = renderWithProviders(
      <EditorPane
        projectId="p1"
        name="policy.yaml"
        files={FILES}
        lints={[]}
        canManage
        onDraftChange={onDraftChange}
        drafts={{ "policy.yaml": "tools: { a: { mode: allow } }\n" }}
        onPersist={noop}
      />,
    );
    expect(onDraftChange).toHaveBeenLastCalledWith(
      { name: "policy.yaml", content: "tools: { a: { mode: allow } }\n" },
      true,
    );
    unmount();
    expect(onDraftChange).toHaveBeenLastCalledWith(null, true);
  });

  it("shows no unsaved indicator and a disabled Save when clean", () => {
    // The file name lives in the tab now, not this pane — so the toolbar is
    // just the save affordance, quiet until there's an edit.
    renderPane();
    expect(screen.queryByText(/unsaved/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save/i })).toBeDisabled();
  });

  it("marks the buffer unsaved when a draft differs from stored", () => {
    renderPane({ "policy.yaml": "tools: { a: { mode: allow } }\n" });
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save/i })).toBeEnabled();
  });

  it("spins Save's icon while saving, its label unchanged", async () => {
    // A Save that never answers.
    vi.spyOn(window, "fetch").mockImplementation(() => new Promise(() => {}));
    renderPane({ "policy.yaml": "tools: { a: { mode: allow } }\n" });

    await userEvent.click(screen.getByRole("button", { name: /save/i }));

    const save = await screen.findByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));
    expect(save.querySelector(".animate-spin")).not.toBeNull();
    expect(save).toBeDisabled();
  });

  it("surfaces a 422 save error inline in the diagnostics bar", async () => {
    stubStatus(422, { detail: "invalid compose document" });
    renderPane({ "policy.yaml": "not: valid: compose\n" });

    await userEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() =>
      expect(screen.getByText("invalid compose document")).toBeInTheDocument(),
    );
  });

  it("surfaces a 409 breaks-resolution error inline", async () => {
    stubStatus(409, { detail: "would break resolution for agent 'bot'" });
    renderPane({ "policy.yaml": "import: [ missing.yaml ]\n" });

    await userEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() =>
      expect(screen.getByText(/would break resolution/)).toBeInTheDocument(),
    );
  });
});

describe("EditorPane's diagnostics bar", () => {
  const lint = (severity: PolicyLint["severity"], message: string) =>
    ({
      code: "unknown-tool",
      severity,
      message,
      source: "policy.yaml",
      tier: null,
      tool: null,
      role: null,
    }) as PolicyLint;

  function barFor(lints: PolicyLint[]) {
    renderWithProviders(
      <EditorPane
        projectId="p1"
        name="policy.yaml"
        files={FILES}
        lints={lints}
        canManage
        onDraftChange={noop}
        drafts={{}}
        onPersist={noop}
      />,
    );
    return screen.getByText(lints[0].message).closest("div.border-t")!;
  }

  it("marks a lint on its line in the editor, at its severity", () => {
    const { container } = renderWithProviders(
      <EditorPane
        projectId="p1"
        name="policy.yaml"
        files={[file("policy.yaml", "tools:\n  refund: {}\n")]}
        lints={[{ ...lint("warning", "w0"), tool: "refund" }]}
        canManage
        onDraftChange={noop}
        drafts={{}}
        onPersist={noop}
      />,
    );
    const range = container.querySelector(".cm-lintRange");
    expect(range?.className).toContain("cm-lintRange-warning");
    expect(range?.closest(".cm-line")?.textContent).toBe("  refund: {}");
  });

  it("takes the colour of the worst it lists", () => {
    expect(
      barFor([lint("info", "i1"), lint("error", "e1")]).className,
    ).toContain("text-deny");
  });

  it("is amber with a warning and no error", () => {
    expect(
      barFor([lint("info", "i2"), lint("warning", "w2")]).className,
    ).toContain("text-approval");
  });

  it("is the info marker's blue with only info", () => {
    expect(barFor([lint("info", "i3")]).className).toContain("text-[#77e]");
  });

  it("survives a lint whose message isn't text", () => {
    renderWithProviders(
      <EditorPane
        projectId="p1"
        name="policy.yaml"
        files={FILES}
        lints={[
          {
            ...lint("error", "x"),
            code: "link-error",
            source: null,
            message: null as unknown as string,
          },
          lint("warning", "still listed"),
        ]}
        canManage
        onDraftChange={noop}
        drafts={{}}
        onPersist={noop}
      />,
    );
    expect(screen.getByText("still listed")).toBeInTheDocument();
  });

  it("shows a composition error naming this file, on the key it names", () => {
    const message =
      "policy.yaml: 1 validation error for Entry\nagents.bot.roles.import\n  Input should be a valid dictionary";
    const { container } = renderWithProviders(
      <EditorPane
        projectId="p1"
        name="policy.yaml"
        files={[
          file("policy.yaml", "agents:\n  bot:\n    roles:\n      import:\n"),
        ]}
        lints={[
          { ...lint("error", message), code: "link-error", source: null },
          // Another file's composition error stays out.
          {
            ...lint("error", "caps/a.yaml: cannot import 'b.yaml': b.yaml"),
            code: "link-error",
            source: null,
          },
        ]}
        canManage
        onDraftChange={noop}
        drafts={{}}
        onPersist={noop}
      />,
    );
    const range = container.querySelector(".cm-lintRange-error");
    expect(range?.closest(".cm-line")?.textContent).toBe("      import:");
    expect(screen.getByText(/validation error for Entry/)).toBeInTheDocument();
    expect(screen.queryByText(/cannot import 'b.yaml'/)).toBeNull();
  });
});
