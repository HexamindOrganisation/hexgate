/**
 * Page-wiring tests for the compose policy editor. With a ready project and a
 * stored policy.yaml the tree lists it, the compose banner reads active, and
 * the resolved policy renders. The later cases drive the tab machinery (open /
 * switch / close), the new-file → Save → clear-dirty path, and the
 * no-project empty state.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast, Toaster } from "sonner";

import { PoliciesPage } from "./Policies";
import { useActive } from "@/lib/active";
import { FULL_BLEED_PAGE } from "@/lib/layout";
import { useUi } from "@/lib/ui";
import { resetAssistant } from "@/lib/assistant";
import { clearPendingDeletes } from "@/lib/pending_deletes";
import { makeQueryClient, renderWithProviders } from "@/test/render";
import { sseResponse } from "@/test/sse";

// The real editor is CodeMirror, which jsdom can't drive by keystroke. Swap it
// for a plain controlled textarea so a test can dirty the buffer. No Policies
// page-wiring test asserts editor internals, so this is safe file-wide.
vi.mock("@/components/PolicyEditor", () => ({
  PolicyEditor: ({
    value,
    onChange,
    readOnly,
    assistantLines,
  }: {
    value: string;
    onChange: (next: string) => void;
    readOnly?: boolean;
    assistantLines?: readonly number[] | null;
  }) => (
    <textarea
      aria-label="policy editor"
      data-assistant-lines={(assistantLines ?? []).join(",")}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

const ORG = {
  id: "org-a",
  slug: "org-a",
  name: "Org A",
  created_at: "2026-01-01T00:00:00Z",
  role: "owner" as const,
};
const PID = "proj-1";

function file(name: string, content: string) {
  return {
    name,
    content,
    content_hash: "h",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

/** The default routes for a ready, compose-active project. */
function baseRoutes(): Record<string, unknown> {
  return {
    "/v1/orgs": [ORG],
    "/v1/orgs/org-a/projects": [{ id: PID, name: "proj-1", org_id: ORG.id }],
    [`/v1/projects/${PID}/policy-files`]: [
      // The entry imports its grant, so `read_ticket` shows only in the
      // resolved inspector, not the file text.
      file("policy.yaml", "import: [ caps.yaml ]\n"),
      file("caps.yaml", "tools: { read_ticket: { mode: allow } }\n"),
    ],
    [`/v1/projects/${PID}/policy/resolve`]: {
      roles: { default: { tools: { read_ticket: { mode: "allow" } } } },
    },
    [`/v1/projects/${PID}/policy/matrix`]: {
      roles: ["default"],
      tools: ["read_ticket"],
      cells: { read_ticket: { default: { mode: "allow", constraint: null } } },
      defaults: { default: { mode: "deny", constraint: null } },
      aliased_default: null,
    },
    [`/v1/projects/${PID}/policy/check`]: { ok: true, lints: [] },
    // A saved new file echoes back its stored row.
    [`/v1/projects/${PID}/policy-files/extra.yaml`]: file("extra.yaml", ""),
  };
}

function stubFetch(routes: Record<string, unknown>): void {
  vi.spyOn(window, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = (typeof input === "string" ? input : input.toString()).split(
        "?",
      )[0];
      const route = routes[path];
      // A function answers with its own response (a turn's stream, a Save).
      if (typeof route === "function") return route(init);
      if (path in routes) {
        return new Response(JSON.stringify(route), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  );
}

afterEach(() => {
  clearPendingDeletes();
  act(() => {
    toast.dismiss();
  });
});

describe("PoliciesPage", () => {
  beforeEach(() => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
    });
    stubFetch(baseRoutes());
  });

  afterEach(() => vi.restoreAllMocks());

  it("lists the entry file and reads as compose-active", async () => {
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    expect(screen.getAllByText("policy.yaml").length).toBeGreaterThan(0);
  });

  // jsdom has no layout, so this pins the class contract: h-screen here made
  // the page a banner-height taller than the space under the shell's banners.
  it("fills the shell's main under the banners, not the window height", async () => {
    const { container } = renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain(FULL_BLEED_PAGE);
    expect(root).not.toHaveClass("h-screen");
  });

  it("opens on the agent a hub link names", async () => {
    renderWithProviders(<PoliciesPage />, {
      initialRoute: "/policies?agent=support_bot",
    });
    await waitFor(() =>
      expect(
        vi
          .mocked(window.fetch)
          .mock.calls.some(([u]) => String(u).includes("agent=support_bot")),
      ).toBe(true),
    );
  });

  it("renders the resolved policy for the entry file's grant", async () => {
    renderWithProviders(<PoliciesPage />);
    await waitFor(() =>
      expect(screen.getByText("read_ticket")).toBeInTheDocument(),
    );
  });

  it("still renders the resolved policy when a lint is an error but not a link error", async () => {
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy/check`]: {
        ok: false,
        lints: [
          {
            code: "unknown-guard",
            severity: "error",
            message: "policy governs guard 'secret_redacter'",
          },
        ],
      },
    });
    renderWithProviders(<PoliciesPage />);
    await waitFor(() =>
      expect(screen.getByText("read_ticket")).toBeInTheDocument(),
    );
    expect(screen.queryByText(/doesn't compose/)).not.toBeInTheDocument();
  });

  it("opens, switches, and closes editor tabs", async () => {
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());

    // Open both files from the tree, so two tabs coexist. caps.yaml isn't open
    // yet (policy.yaml is the default tab), so its tree row is unambiguous;
    // once it's the active tab, policy.yaml's tree row is the unambiguous one.
    await userEvent.click(screen.getByText("caps.yaml"));
    await userEvent.click(screen.getByText("policy.yaml"));

    // The tab bar carries one titled tab per open file.
    await waitFor(() =>
      expect(screen.getByTitle("caps.yaml")).toBeInTheDocument(),
    );
    // Switch to the caps.yaml tab (its container is titled by full name; tree
    // rows carry no title).
    await userEvent.click(screen.getByTitle("caps.yaml"));

    // Close a tab via its close affordance.
    const closers = screen.getAllByTitle("Close tab");
    await userEvent.click(closers[0]);
    await waitFor(() =>
      expect(screen.getAllByTitle("Close tab").length).toBe(closers.length - 1),
    );
  });

  it("creates a new in-memory file and opens it in a tab", async () => {
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: /new file/i }));
    const input = screen.getByPlaceholderText(/e\.g\./i);
    await userEvent.type(input, "extra.yaml{Enter}");

    // The new buffer opens in its own tab (the file name lives there now, not
    // in a separate editor header).
    await waitFor(() =>
      expect(screen.getByTitle("extra.yaml")).toBeInTheDocument(),
    );
  });

  describe("in Focus", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("folds the tree to a rail that leaves Focus on a wide screen", async () => {
      vi.stubGlobal("innerWidth", 1600);
      renderWithProviders(<PoliciesPage />);
      await userEvent.click(
        await screen.findByRole("button", { name: "Focus" }),
      );
      expect(useUi.getState().focus).toBe(true);
      await userEvent.click(
        screen.getByRole("button", { name: "Show the files" }),
      );
      expect(useUi.getState().focus).toBe(false);
    });

    it("hides the tree on a laptop, rail and all", async () => {
      vi.stubGlobal("innerWidth", 1280);
      renderWithProviders(<PoliciesPage />);
      await userEvent.click(
        await screen.findByRole("button", { name: "Focus" }),
      );
      expect(
        screen.queryByRole("button", { name: "Show the files" }),
      ).not.toBeInTheDocument();
    });
  });

  it("shows the no-project empty state when none is active", async () => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: null });
    });
    renderWithProviders(<PoliciesPage />);
    await waitFor(() =>
      expect(screen.getByText(/No project selected/i)).toBeInTheDocument(),
    );
  });

  it("keeps the editor and inspector panes in sync on the entry file", async () => {
    renderWithProviders(<PoliciesPage />);
    // The editor header names the open file; the inspector resolves it.
    await waitFor(() =>
      expect(screen.getByText("read_ticket")).toBeInTheDocument(),
    );
    const header = screen.getAllByTitle("policy.yaml");
    expect(within(header[0]).getByText("policy.yaml")).toBeInTheDocument();
  });

  it("removes a deleted file's tab so its buffer can't resurrect it", async () => {
    const routes = baseRoutes();
    vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      const path = (typeof input === "string" ? input : input.toString()).split(
        "?",
      )[0];
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (path in routes) {
        return new Response(JSON.stringify(routes[path]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());

    // Open caps.yaml, then switch back to policy.yaml so caps.yaml is a
    // background tab (its title is then unambiguous — not also the editor header).
    await userEvent.click(screen.getByText("caps.yaml"));
    await userEvent.click(screen.getByText("policy.yaml"));
    await waitFor(() =>
      expect(screen.getByTitle("caps.yaml")).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByTitle("Delete caps.yaml"));

    // The tab (and the file) are gone — no phantom tab whose Save re-creates it.
    await waitFor(() =>
      expect(screen.queryByTitle("caps.yaml")).not.toBeInTheDocument(),
    );
  });

  describe("undoing a delete from the tree", () => {
    const NOTES = "tools: { b: { mode: allow } }\n";
    const STORED_NOTES = { ...file("notes.yaml", NOTES), text_hash: "h1" };

    /** The base project plus notes.yaml, which nothing imports, with a
     * DELETE that removes it and a PUT that answers as `put` says; the PUT
     * bodies are kept. */
    function stubNotes(put: () => Response) {
      const routes = baseRoutes();
      const key = `/v1/projects/${PID}/policy-files`;
      routes[key] = [...(routes[key] as unknown[]), STORED_NOTES];
      // A second project, empty, to switch to.
      routes["/v1/orgs/org-a/projects"] = [
        { id: PID, name: "proj-1", org_id: ORG.id },
        { id: "proj-2", name: "proj-2", org_id: ORG.id },
      ];
      routes["/v1/projects/proj-2/policy-files"] = [];
      const puts: unknown[] = [];
      vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
        const path = (
          typeof input === "string" ? input : input.toString()
        ).split("?")[0];
        if (path.startsWith(`${key}/`) && init?.method === "DELETE") {
          const name = path.slice(key.length + 1);
          routes[key] = (routes[key] as { name: string }[]).filter(
            (f) => f.name !== name,
          );
          return new Response(null, { status: 204 });
        }
        if (path === `${key}/notes.yaml` && init?.method === "PUT") {
          puts.push(JSON.parse(init.body as string));
          const res = put();
          // Created again: listed again, as the server answered.
          if (res.ok) {
            routes[key] = [
              ...(routes[key] as unknown[]),
              await res.clone().json(),
            ];
          }
          return res;
        }
        if (path in routes) return Response.json(routes[path]);
        return new Response("not found", { status: 404 });
      });
      return puts;
    }

    it("puts the file back as it was stored, and its draft in the editor", async () => {
      const puts = stubNotes(() => Response.json(STORED_NOTES));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByText("notes.yaml"));
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(NOTES));
      fireEvent.change(editor, { target: { value: NOTES + "# mine\n" } });

      await userEvent.click(screen.getByTitle("Delete notes.yaml"));
      expect(await screen.findByText("Deleted notes.yaml")).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.queryByText("notes.yaml")).not.toBeInTheDocument(),
      );

      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      // Created again from its stored content, only if no file took the name.
      await waitFor(() =>
        expect(puts).toEqual([{ content: NOTES, if_absent: true }]),
      );
      expect(
        await screen.findByText("Restored notes.yaml"),
      ).toBeInTheDocument();
      // Its tab back, the draft over it, still unsaved.
      expect(await screen.findByLabelText("policy editor")).toHaveValue(
        NOTES + "# mine\n",
      );
      expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
      // Written against what is stored again: nothing to reconcile.
      expect(
        screen.queryByText("Changed since you started editing"),
      ).not.toBeInTheDocument();
    });

    it("keeps a draft flagged that was behind the stored file", async () => {
      // Put back, the file's hash is not the one the draft was written
      // against: the stored file had moved on under the draft.
      stubNotes(() => Response.json({ ...STORED_NOTES, text_hash: "h2" }));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByText("notes.yaml"));
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(NOTES));
      fireEvent.change(editor, { target: { value: NOTES + "# mine\n" } });
      await userEvent.click(screen.getByTitle("Delete notes.yaml"));
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(
        await screen.findByText("Changed since you started editing"),
      ).toBeInTheDocument();
    });

    it("leaves alone a new file of that name opened since", async () => {
      stubNotes(() => Response.json(STORED_NOTES));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByText("notes.yaml"));
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(NOTES));
      fireEvent.change(editor, { target: { value: NOTES + "# mine\n" } });
      await userEvent.click(screen.getByTitle("Delete notes.yaml"));
      const undo = await screen.findByRole("button", { name: "Undo" });

      // A new notes.yaml, not saved, with its own text.
      fireEvent.click(screen.getByRole("button", { name: /new file/i }));
      const input = screen.getByPlaceholderText(/e\.g\./i);
      fireEvent.change(input, { target: { value: "notes.yaml" } });
      fireEvent.keyDown(input, { key: "Enter" });
      const fresh = await screen.findByLabelText("policy editor");
      fireEvent.change(fresh, { target: { value: "# new\n" } });

      await userEvent.click(undo);
      expect(
        await screen.findByText("Restored notes.yaml"),
      ).toBeInTheDocument();
      // The new text stays, in its one tab, and across a tab switch.
      expect(screen.getByLabelText("policy editor")).toHaveValue("# new\n");
      expect(screen.getAllByTitle("notes.yaml")).toHaveLength(1);
      await userEvent.click(screen.getByText("policy.yaml"));
      await userEvent.click(screen.getByTitle("notes.yaml"));
      expect(await screen.findByLabelText("policy editor")).toHaveValue(
        "# new\n",
      );
    });

    it("puts back a file never opened, with no tab and no draft", async () => {
      const puts = stubNotes(() => Response.json(STORED_NOTES));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(
        await screen.findByText("Restored notes.yaml"),
      ).toBeInTheDocument();
      expect(puts).toEqual([{ content: NOTES, if_absent: true }]);
      // Listed again, but no tab opened for it, nothing unsaved.
      expect(await screen.findByText("notes.yaml")).toBeInTheDocument();
      expect(screen.queryByTitle("notes.yaml")).not.toBeInTheDocument();
      expect(screen.queryByText(/unsaved changes/i)).toBeNull();
    });

    it("hides the toast on another project, and shows it again on coming back", async () => {
      const puts = stubNotes(() => Response.json(STORED_NOTES));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      expect(await screen.findByText("Deleted notes.yaml")).toBeInTheDocument();
      act(() => {
        useActive.setState({ activeOrgId: ORG.id, activeProjectId: "proj-2" });
      });
      await waitFor(() =>
        expect(
          screen.queryByText("Deleted notes.yaml"),
        ).not.toBeInTheDocument(),
      );
      act(() => {
        useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
      });
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(
        await screen.findByText("Restored notes.yaml"),
      ).toBeInTheDocument();
      expect(puts).toEqual([{ content: NOTES, if_absent: true }]);
    });

    it("shows the toast again on coming back to the page, the draft still put back", async () => {
      stubNotes(() => Response.json(STORED_NOTES));
      const page = renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByText("notes.yaml"));
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(NOTES));
      fireEvent.change(editor, { target: { value: NOTES + "# mine\n" } });
      await userEvent.click(screen.getByTitle("Delete notes.yaml"));
      expect(await screen.findByText("Deleted notes.yaml")).toBeInTheDocument();

      // Leaving Policies: the toast goes, the delete is kept.
      page.rerender(
        <>
          {null}
          <Toaster />
        </>,
      );
      await waitFor(() =>
        expect(
          screen.queryByText("Deleted notes.yaml"),
        ).not.toBeInTheDocument(),
      );
      page.rerender(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(await screen.findByLabelText("policy editor")).toHaveValue(
        NOTES + "# mine\n",
      );
      expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    });

    it("opens nothing on the project switched to while an undo runs", async () => {
      let answer: (r: Response) => void = () => {};
      const held = new Promise<Response>((r) => (answer = r));
      const puts = stubNotes(() => {
        throw new Error("answered below");
      });
      const fetchMock = vi.mocked(window.fetch);
      const stubbed = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        init?.method === "PUT" ? held : stubbed(input, init),
      );
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByText("notes.yaml"));
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(NOTES));
      fireEvent.change(editor, { target: { value: NOTES + "# mine\n" } });
      await userEvent.click(screen.getByTitle("Delete notes.yaml"));
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      act(() => {
        useActive.setState({ activeOrgId: ORG.id, activeProjectId: "proj-2" });
      });
      await act(async () => {
        answer(Response.json(STORED_NOTES));
      });
      expect(
        await screen.findByText("Restored notes.yaml"),
      ).toBeInTheDocument();
      expect(puts).toEqual([]);
      // Its tab and its draft belong to the other project: none here.
      expect(screen.queryByTitle("notes.yaml")).not.toBeInTheDocument();
      expect(screen.queryByText(/unsaved changes/i)).toBeNull();
    });

    it("shows one toast per delete, each once", async () => {
      stubNotes(() => Response.json(STORED_NOTES));
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      await screen.findByText("Deleted notes.yaml");
      await userEvent.click(screen.getByTitle("Delete caps.yaml"));
      await screen.findByText("Deleted caps.yaml");
      expect(screen.getAllByText("Deleted notes.yaml")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(2);
    });

    it("forgets a delete whose toast is closed", async () => {
      stubNotes(() => Response.json(file("notes.yaml", NOTES)));
      const page = renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      await screen.findByText("Deleted notes.yaml");
      await userEvent.click(
        screen.getByRole("button", { name: "Close toast" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByText("Deleted notes.yaml"),
        ).not.toBeInTheDocument(),
      );
      // Not shown again on coming back.
      page.rerender(
        <>
          {null}
          <Toaster />
        </>,
      );
      page.rerender(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await waitFor(() =>
        expect(screen.getByText("active")).toBeInTheDocument(),
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText("Deleted notes.yaml")).not.toBeInTheDocument();
    });

    it.each([
      [
        "the server's message",
        () => Response.json({ detail: "storage is down" }, { status: 500 }),
        "storage is down",
      ],
      [
        "that it could not, when the server can't be reached",
        () => {
          throw new TypeError("offline");
        },
        "Could not restore notes.yaml",
      ],
    ])("says %s when the undo fails", async (_what, put, message) => {
      stubNotes(put);
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(await screen.findByText(message)).toBeInTheDocument();
      // Still deleted: Undo is offered again.
      expect(
        await screen.findByRole("button", { name: "Undo" }),
      ).toBeInTheDocument();
    });

    it("overwrites nothing when a file took the name since", async () => {
      const puts = stubNotes(() =>
        Response.json({ detail: { code: "stale" } }, { status: 409 }),
      );
      renderWithProviders(
        <>
          <PoliciesPage />
          <Toaster />
        </>,
      );
      await userEvent.click(await screen.findByTitle("Delete notes.yaml"));
      await userEvent.click(
        await screen.findByRole("button", { name: "Undo" }),
      );
      expect(
        await screen.findByText(
          "notes.yaml was created again since: not restored, nothing overwritten",
        ),
      ).toBeInTheDocument();
      expect(puts).toHaveLength(1);
    });
  });

  it("resets editor tabs when the active project changes", async () => {
    const PID2 = "proj-2";
    stubFetch({
      ...baseRoutes(),
      "/v1/orgs/org-a/projects": [
        { id: PID, name: "proj-1", org_id: ORG.id },
        { id: PID2, name: "proj-2", org_id: ORG.id },
      ],
      [`/v1/projects/${PID2}/policy-files`]: [
        file("policy.yaml", "tools: { other: { mode: allow } }\n"),
      ],
      [`/v1/projects/${PID2}/policy/resolve`]: { roles: {} },
      [`/v1/projects/${PID2}/policy/check`]: { ok: true, lints: [] },
    });
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());

    // Open caps.yaml (project 1) as a background tab.
    await userEvent.click(screen.getByText("caps.yaml"));
    await userEvent.click(screen.getByText("policy.yaml"));
    await waitFor(() =>
      expect(screen.getByTitle("caps.yaml")).toBeInTheDocument(),
    );

    // Switching projects must not carry project 1's tab over (else a Save here
    // would write project 1's buffer into project 2).
    act(() => {
      useActive.setState({ activeProjectId: PID2 });
    });
    await waitFor(() =>
      expect(screen.queryByTitle("caps.yaml")).not.toBeInTheDocument(),
    );
  });

  it("drops a dirty buffer when switching to a cached project (no cross-project write)", async () => {
    const PID2 = "proj-2";
    const P2_POLICY = "tools: { other: { mode: allow } }\n";
    stubFetch({
      ...baseRoutes(),
      "/v1/orgs/org-a/projects": [
        { id: PID, name: "proj-1", org_id: ORG.id },
        { id: PID2, name: "proj-2", org_id: ORG.id },
      ],
      [`/v1/projects/${PID2}/policy-files`]: [file("policy.yaml", P2_POLICY)],
      [`/v1/projects/${PID2}/policy/resolve`]: { roles: {} },
      [`/v1/projects/${PID2}/policy/check`]: { ok: true, lints: [] },
    });

    // Pre-seed project 2's file cache so the later switch to it never hits the
    // loading state that would unmount the pane (the bug's precondition) — no
    // warm-up round-trips, so the test stays deterministic.
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 30_000 },
        mutations: { retry: false },
      },
    });
    qc.setQueryData(["policy-files", PID2], [file("policy.yaml", P2_POLICY)]);
    renderWithProviders(<PoliciesPage />, { client: qc });
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());

    // Dirty project 1's policy.yaml without saving (one-shot change).
    const editor = screen.getByLabelText("policy editor");
    fireEvent.change(editor, {
      target: { value: "import: [ caps.yaml ]\n# zzAAA_PROJECT_A" },
    });
    expect(editor).toHaveValue("import: [ caps.yaml ]\n# zzAAA_PROJECT_A");

    // Switch to the pre-cached project 2 — the pane stays mounted (no loading),
    // so only the key={projectId} remount stops project 1's buffer from
    // surviving. The editor must show project 2's stored content, not the dirty
    // project-1 text.
    act(() => useActive.setState({ activeProjectId: PID2 }));
    await waitFor(
      () =>
        expect(screen.getByLabelText("policy editor")).toHaveValue(P2_POLICY),
      { timeout: 3000 },
    );
  });
});

describe("PoliciesPage on a classic project", () => {
  const OWN = "version: 1\n# support_bot's own policy\n";

  function agent(name: string, policy_yaml: string) {
    return {
      id: `a-${name}`,
      name,
      agent_yaml: `name: ${name}\n`,
      policy_yaml,
      system_md: "",
      updated_at: "2026-01-01T00:00:00Z",
    };
  }

  function classicRoutes(): Record<string, unknown> {
    return {
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/agents`]: [
        agent("support_bot", OWN),
        agent("admin_bot", "version: 1\n"),
      ],
    };
  }

  beforeEach(() => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("lists the agents' own policies, and opens one read only", async () => {
    stubFetch(classicRoutes());
    renderWithProviders(<PoliciesPage />);
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "support_bot" },
        {
          timeout: 5000,
        },
      ),
    );
    const editor = screen.getByLabelText("policy editor");
    expect(editor).toHaveValue(OWN);
    expect(editor).toHaveAttribute("readonly");
    expect(screen.getByText(/generated policy, read only/)).toBeInTheDocument();
    // Its tab is named after the agent (the tree's row says the same on
    // hover), never by its internal key, with no file's Save.
    const tab = screen
      .getAllByTitle("support_bot's own policy")
      .find((el) => within(el).queryByTitle("Close tab"));
    expect(tab).toHaveTextContent("support_bot");
    expect(screen.queryByTitle(/agent:/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
  });

  /** The group's toggle, named by its title and its dot. */
  const group = () =>
    screen.getByRole("button", { name: /Generated policies/ });

  it("marks them enforced, open, on a classic project", async () => {
    stubFetch(classicRoutes());
    renderWithProviders(<PoliciesPage />);
    await screen.findByRole(
      "button",
      { name: "support_bot" },
      {
        timeout: 5000,
      },
    );
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("img", { name: "Enforced" })).toBeInTheDocument();
  });

  it("folds them, marked not enforced, once the project has a policy.yaml", async () => {
    const qc = makeQueryClient();
    stubFetch(classicRoutes());
    renderWithProviders(<PoliciesPage />, { client: qc });
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "support_bot" },
        {
          timeout: 5000,
        },
      ),
    );
    act(() =>
      qc.setQueryData(
        ["policy-files", PID],
        [file("policy.yaml", "import: [ caps.yaml ]\n")],
      ),
    );
    await waitFor(() =>
      expect(group()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(
      screen.getAllByRole("img", { name: "Not enforced" }).length,
    ).toBeGreaterThan(0);
    // The open tab stays, as a reference that says it no longer applies.
    expect(screen.getByText(/Kept as its fallback/)).toBeInTheDocument();
    // Still there to open by hand.
    fireEvent.click(group());
    expect(group()).toHaveAttribute("aria-expanded", "true");
  });

  it("claims nothing, and shows no classic banner, when the files fail to load", async () => {
    // An empty list would read as "no policy.yaml": enforced, wrongly.
    const routes = classicRoutes();
    delete routes[`/v1/projects/${PID}/policy-files`];
    stubFetch(routes);
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText(
        "Couldn't load this project's policy files.",
        {},
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Generated policies/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("img", { name: /Enforced|Not enforced/ }),
    ).toBeNull();
    expect(screen.queryByText(/classic/i)).toBeNull();
  });

  it("lists them folded on a composed project", async () => {
    stubFetch({
      ...classicRoutes(),
      [`/v1/projects/${PID}/policy-files`]:
        baseRoutes()[`/v1/projects/${PID}/policy-files`],
    });
    renderWithProviders(<PoliciesPage />);
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(group()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(
      screen.getByRole("img", { name: "Not enforced" }),
    ).toBeInTheDocument();
  });
});

describe("PoliciesPage after the assistant saves a change", () => {
  const OLD = "import: [ caps.yaml ]\n";
  const NEW = "import: [ caps.yaml ]\n# lowered by the assistant\n";
  const SUMMARY = "Lower the refund cap";

  function stored(name: string, content: string, hash: string) {
    return { ...file(name, content), text_hash: hash };
  }

  /** The base routes with the assistant on, policy.yaml at `OLD`, and a
   * turn that saves `name` as `NEW` (hash "h-new"), policy.yaml by default.
   * Returns the routes, so a test can change what the files read answers. */
  // A refetch is done once per change id, for the whole module: a fresh id
  // per test keeps one test's change from counting as handled in the next.
  let changes = 0;

  function stubAssistant(name = "policy.yaml"): Record<string, unknown> {
    const changeId = `chg_${++changes}`;
    const routes: Record<string, unknown> = {
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [
        stored("policy.yaml", OLD, "h-old"),
        stored("caps.yaml", "tools: {}\n", "h-caps"),
      ],
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: true,
        mode: "read_write",
        can_write: true,
        verified: true,
      },
      [`/v1/projects/${PID}/assistant/token`]: {
        token: "t",
        expires_at: "x",
        can_write: true,
      },
    };
    // The stored change, read for its text: NEW adds line 2 to OLD.
    const wasStored = name === "policy.yaml";
    routes[`/v1/projects/${PID}/policy/changes/${changeId}`] = {
      id: changeId,
      project_id: PID,
      session_id: null,
      summary: SUMMARY,
      created_at: "2026-11-30T00:00:00Z",
      files: [
        {
          name,
          before_content: wasStored ? OLD : null,
          before_hash: wasStored ? "h-old" : null,
          after_content: NEW,
          after_hash: "h-new",
        },
      ],
      checks: [{ id: "yaml", status: "pass" }],
      effect: { changes: [] },
    };
    routes[`/v1/assistant/projects/${PID}/turns`] = () => {
      // The save lands on the api before the event reaches the page.
      const before = routes[`/v1/projects/${PID}/policy-files`] as {
        name: string;
      }[];
      routes[`/v1/projects/${PID}/policy-files`] = [
        ...before.filter((f) => f.name !== name),
        stored(name, NEW, "h-new"),
      ];
      return sseResponse(
        {
          type: "CUSTOM",
          name: "change",
          value: {
            change_id: changeId,
            summary: SUMMARY,
            files: [
              {
                name,
                before_hash: before.some((f) => f.name === name)
                  ? "h-old"
                  : null,
                after_hash: "h-new",
              },
            ],
            checks: [{ id: "yaml", status: "pass" }],
          },
        },
        { type: "RUN_FINISHED" },
      );
    };
    stubFetch(routes);
    return routes;
  }

  async function askForChange() {
    await userEvent.type(
      // The tab appears once the assistant's config is read.
      await screen.findByLabelText("Message the agent", {}, { timeout: 5000 }),
      "lower it{Enter}",
    );
  }

  /** The editor lines marked as the assistant's, as "2,3"; "" for none. */
  function marks() {
    return screen
      .getByLabelText("policy editor")
      .getAttribute("data-assistant-lines");
  }

  beforeEach(() => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
    });
  });

  afterEach(() => {
    resetAssistant();
    vi.restoreAllMocks();
  });

  it("refetches the files and a clean buffer shows the new text", async () => {
    stubAssistant();
    renderWithProviders(<PoliciesPage />);
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(OLD),
    );
    expect(screen.queryByText("Changed by the assistant")).toBeNull();

    await askForChange();
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(NEW),
    );
    expect(screen.getByText("Changed by the assistant")).toBeInTheDocument();
    expect(
      screen.getByText(SUMMARY, { selector: "[title]" }),
    ).toBeInTheDocument();
    // The line the change added, read from the stored change.
    await waitFor(() => expect(marks()).toBe("2"));
  });

  it("clears the marks with the bar on the first edit", async () => {
    stubAssistant();
    renderWithProviders(<PoliciesPage />);
    await askForChange();
    await waitFor(() => expect(marks()).toBe("2"));

    fireEvent.change(screen.getByLabelText("policy editor"), {
      target: { value: NEW + "# mine\n" },
    });
    expect(screen.queryByText("Changed by the assistant")).toBeNull();
    expect(marks()).toBe("");
  });

  it("keeps unsaved edits and shows no bar on that file", async () => {
    stubAssistant();
    const qc = makeQueryClient();
    renderWithProviders(<PoliciesPage />, { client: qc });
    const editor = await screen.findByLabelText("policy editor");
    await waitFor(() => expect(editor).toHaveValue(OLD));
    fireEvent.change(editor, { target: { value: "# mine\n" } });

    await askForChange();
    // The event has been read: the page holds the files the change left.
    await waitFor(() =>
      expect(
        qc
          .getQueryData<
            { name: string; text_hash: string }[]
          >(["policy-files", PID])
          ?.find((f) => f.name === "policy.yaml")?.text_hash,
      ).toBe("h-new"),
    );
    expect(screen.getByLabelText("policy editor")).toHaveValue("# mine\n");
    expect(screen.queryByText("Changed by the assistant")).toBeNull();
    expect(marks()).toBe("");
    // Once the change card has read the change, its lines are known: still
    // no marks, because the bar is not shown.
    await waitFor(() =>
      expect(
        vi
          .mocked(window.fetch)
          .mock.calls.some(([u]) => String(u).includes("/policy/changes/")),
      ).toBe(true),
    );
    expect(marks()).toBe("");
  });

  describe("over unsaved edits", () => {
    const BANNER = "Changed by the assistant since you started editing";

    /** Answers a Save of policy.yaml as `answer` does, and keeps the bodies
     * it was sent. */
    function onSave(
      routes: Record<string, unknown>,
      answer: () => Response | Promise<Response> = () =>
        Response.json(stored("policy.yaml", "# mine\n", "h-mine")),
    ) {
      const bodies: Record<string, unknown>[] = [];
      routes[`/v1/projects/${PID}/policy-files/policy.yaml`] = (
        init?: RequestInit,
      ) => {
        bodies.push(JSON.parse(init?.body as string));
        return answer();
      };
      return bodies;
    }

    /** The bar's Discard mine, confirmed in its dialog. */
    async function discardMine() {
      await userEvent.click(
        screen.getByRole("button", { name: "Discard mine" }),
      );
      const dialog = await screen.findByRole("dialog");
      await userEvent.click(
        within(dialog).getByRole("button", { name: "Discard mine" }),
      );
    }

    async function editThenAsk() {
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await askForChange();
      return screen.findByText(BANNER, {}, { timeout: 3000 });
    }

    it("saves a draft against the version it started from", async () => {
      const bodies = onSave(stubAssistant());
      renderWithProviders(<PoliciesPage />);
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      await waitFor(() =>
        expect(bodies).toEqual([{ content: "# mine\n", base_hash: "h-old" }]),
      );
    });

    it("says the assistant changed the file, and Reload takes its version", async () => {
      stubAssistant();
      renderWithProviders(<PoliciesPage />);
      await editThenAsk();
      expect(screen.getByRole("alert")).toHaveTextContent(SUMMARY);
      // The edits are still there until the user chooses, and Save waits
      // for that choice.
      expect(screen.getByLabelText("policy editor")).toHaveValue("# mine\n");
      const save = screen.getByRole("button", { name: /^save$/i });
      expect(save).toBeDisabled();
      // And hovering it says why.
      expect(save.parentElement).toHaveAttribute(
        "title",
        expect.stringMatching(/changed since you started editing/),
      );
      // Discard waits too: the bar's Reload is the same choice.
      const discard = screen.getByRole("button", { name: /^discard$/i });
      expect(discard).toBeDisabled();
      expect(discard.parentElement).toHaveAttribute(
        "title",
        expect.stringMatching(/choose in the bar above/),
      );

      await discardMine();
      expect(screen.getByLabelText("policy editor")).toHaveValue(NEW);
      expect(screen.queryByText(BANNER)).toBeNull();
      expect(screen.queryByText(/unsaved changes/i)).toBeNull();
    });

    it("asks before discarding the edits, and keeps them on Cancel", async () => {
      stubAssistant();
      renderWithProviders(<PoliciesPage />);
      await editThenAsk();
      // The choices say what they cost.
      expect(
        screen.getByRole("button", { name: "Keep mine, overwrite theirs" }),
      ).toBeInTheDocument();
      await userEvent.click(
        screen.getByRole("button", { name: "Discard mine" }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Discard your edits to policy.yaml?");
      expect(dialog).toHaveTextContent("can't be undone");
      await userEvent.click(
        within(dialog).getByRole("button", { name: "Cancel" }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByLabelText("policy editor")).toHaveValue("# mine\n");
      expect(screen.getByText(BANNER)).toBeInTheDocument();
    });

    it("keeps what is typed during a Save as a draft over the saved version", async () => {
      // The first Save is held until more has been typed.
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let saves = 0;
      const bodies = onSave(stubAssistant(), async () => {
        saves += 1;
        if (saves === 1) await held;
        return Response.json(stored("policy.yaml", "# mine\n", "h-mine"));
      });
      renderWithProviders(<PoliciesPage />);
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      fireEvent.change(editor, { target: { value: "# mine\n# more\n" } });
      await act(async () => release());
      await waitFor(() => expect(bodies).toHaveLength(1));

      // Still the user's draft, over what that Save wrote.
      expect(screen.getByLabelText("policy editor")).toHaveValue(
        "# mine\n# more\n",
      );
      // The assistant then changes the file: the bar, Save off, and the
      // assistant's line marks kept off the user's text.
      await askForChange();
      expect(
        await screen.findByText(BANNER, {}, { timeout: 3000 }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
      expect(marks()).toBe("");

      // Keeping the edits, Save replaces the assistant's version knowingly.
      await userEvent.click(screen.getByRole("button", { name: /^Keep mine/ }));
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      await waitFor(() =>
        expect(bodies[1]).toEqual({
          content: "# mine\n# more\n",
          base_hash: "h-new",
        }),
      );
    });

    it("keeps the edits, and Save replaces the assistant's version knowingly", async () => {
      const bodies = onSave(stubAssistant());
      renderWithProviders(<PoliciesPage />);
      await editThenAsk();

      await userEvent.click(screen.getByRole("button", { name: /^Keep mine/ }));
      expect(screen.queryByText(BANNER)).toBeNull();
      expect(screen.getByLabelText("policy editor")).toHaveValue("# mine\n");
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      await waitFor(() =>
        expect(bodies).toEqual([{ content: "# mine\n", base_hash: "h-new" }]),
      );
    });

    it("shows a Save refused as stale as the bar, not as an error", async () => {
      const errors = vi.spyOn(toast, "error");
      const routes = stubAssistant();
      onSave(routes, () => {
        // Saved from another tab meanwhile: the refetch reads that version.
        routes[`/v1/projects/${PID}/policy-files`] = [
          stored("policy.yaml", "# theirs\n", "h-theirs"),
          stored("caps.yaml", "tools: {}\n", "h-caps"),
        ];
        return Response.json({ detail: { code: "stale" } }, { status: 409 });
      });
      renderWithProviders(<PoliciesPage />);
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));

      expect(
        await screen.findByText("Changed since you started editing"),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("policy editor")).toHaveValue("# mine\n");
      // Not listed as an error in the draft.
      expect(screen.queryByText(/stale/i)).toBeNull();
      // The toast holds whether the file was saved or deleted meanwhile.
      expect(errors).toHaveBeenCalledWith(
        "policy.yaml was saved or deleted elsewhere",
      );
    });

    it("closes the tab of a file deleted under the draft on Reload", async () => {
      const routes = stubAssistant();
      const bodies = onSave(routes, () => {
        // Deleted elsewhere meanwhile.
        routes[`/v1/projects/${PID}/policy-files`] = [
          stored("caps.yaml", "tools: {}\n", "h-caps"),
        ];
        return Response.json({ detail: { code: "stale" } }, { status: 409 });
      });
      renderWithProviders(<PoliciesPage />);
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      await userEvent.click(screen.getAllByText("policy.yaml")[0]);
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      expect(
        await screen.findByText("Deleted since you started editing"),
      ).toBeInTheDocument();
      // Nothing to overwrite: keeping the edits creates the file again.
      expect(
        screen.getByRole("button", { name: "Keep mine, create it again" }),
      ).toBeInTheDocument();

      await discardMine();
      // No empty unsaved buffer left for a Save to create the file again.
      expect(
        screen.queryByText("Deleted since you started editing"),
      ).toBeNull();
      expect(screen.queryByText(/unsaved changes/i)).toBeNull();
      expect(screen.queryByRole("tab", { name: /policy\.yaml/ })).toBeNull();
      expect(
        screen.queryByLabelText("policy editor") as HTMLTextAreaElement | null,
      ).not.toHaveValue("");
      expect(bodies).toHaveLength(1);
    });

    it("says a file deleted under the draft is, and keeping the edits creates it again", async () => {
      const routes = stubAssistant();
      let refused = false;
      const bodies = onSave(routes, () => {
        if (refused) {
          return Response.json(stored("policy.yaml", "# mine\n", "h-mine"));
        }
        refused = true;
        // Deleted elsewhere meanwhile.
        routes[`/v1/projects/${PID}/policy-files`] = [
          stored("caps.yaml", "tools: {}\n", "h-caps"),
        ];
        return Response.json({ detail: { code: "stale" } }, { status: 409 });
      });
      renderWithProviders(<PoliciesPage />);
      const editor = await screen.findByLabelText("policy editor");
      await waitFor(() => expect(editor).toHaveValue(OLD));
      // Opened by the user, so it stays open once it is gone from the files.
      await userEvent.click(screen.getAllByText("policy.yaml")[0]);
      fireEvent.change(editor, { target: { value: "# mine\n" } });
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      expect(
        await screen.findByText("Deleted since you started editing"),
      ).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: /^Keep mine/ }));
      await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
      // Created again, only if no one has created it since.
      await waitFor(() =>
        expect(bodies.at(-1)).toEqual({ content: "# mine\n", if_absent: true }),
      );
    });
  });

  it("hides the bar once the file no longer holds the assistant's text", async () => {
    stubAssistant();
    const qc = makeQueryClient();
    renderWithProviders(<PoliciesPage />, { client: qc });
    await askForChange();
    await waitFor(() => expect(marks()).toBe("2"));

    // Saved again since, by someone else: the stored text is no longer the
    // one the change left.
    act(() =>
      qc.setQueryData(
        ["policy-files", PID],
        [stored("policy.yaml", "# theirs\n", "h-theirs")],
      ),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue("# theirs\n"),
    );
    expect(screen.queryByText("Changed by the assistant")).toBeNull();
    expect(marks()).toBe("");
  });

  it("does not refetch the files again for a change it handled", async () => {
    stubAssistant();
    // One cache for both visits, as in the app.
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    const filesReads = () =>
      vi
        .mocked(window.fetch)
        .mock.calls.filter(([u]) =>
          String(u).endsWith(`/projects/${PID}/policy-files`),
        ).length;
    const { unmount } = renderWithProviders(<PoliciesPage />, { client: qc });
    await askForChange();
    await screen.findByText("Changed by the assistant");
    const reads = filesReads();
    unmount();

    renderWithProviders(<PoliciesPage />, { client: qc });
    await screen.findByText("Changed by the assistant");
    expect(filesReads()).toBe(reads);
  });

  it("drops an empty new file's buffer once the assistant saves it", async () => {
    stubAssistant("extra.yaml");
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /new file/i }));
    await userEvent.type(
      screen.getByPlaceholderText(/e\.g\./i),
      "extra.yaml{Enter}",
    );
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(""),
    );

    await askForChange();
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(NEW),
    );
    // Saved, so not unsaved: back on the tab, the stored text shows.
    await waitFor(() =>
      expect(screen.queryByTitle("Unsaved changes")).toBeNull(),
    );
    expect(screen.getByText("Changed by the assistant")).toBeInTheDocument();
    // A file the change created is the assistant's whole.
    await waitFor(() => expect(marks()).toBe("1,2"));
  });

  /** Opens a new file from the tree, its name set in one change. */
  async function newFile(name: string) {
    fireEvent.click(screen.getByRole("button", { name: /new file/i }));
    const input = screen.getByPlaceholderText(/e\.g\./i);
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTitle(name)).toBeInTheDocument());
  }

  it("drops an empty new file's buffer saved while another tab shows", async () => {
    stubAssistant("extra.yaml");
    renderWithProviders(<PoliciesPage />);
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    await newFile("extra.yaml");
    await userEvent.click(screen.getByText("policy.yaml"));
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(OLD),
    );

    await askForChange();
    await waitFor(() =>
      expect(screen.queryByTitle("Unsaved changes")).toBeNull(),
    );
    // The editor's tab: the change card names the file too.
    await userEvent.click(screen.getAllByTitle("extra.yaml")[0]);
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(NEW),
    );
  });

  it("keeps a new file's buffer the user emptied after typing", async () => {
    stubAssistant("extra.yaml");
    const qc = makeQueryClient();
    renderWithProviders(<PoliciesPage />, { client: qc });
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    await newFile("extra.yaml");
    const editor = screen.getByLabelText("policy editor");
    fireEvent.change(editor, { target: { value: "x" } });
    fireEvent.change(editor, { target: { value: "" } });

    await askForChange();
    // The event has been read: the page holds the file the change created.
    await waitFor(() =>
      expect(
        qc
          .getQueryData<{ name: string }[]>(["policy-files", PID])
          ?.some((f) => f.name === "extra.yaml"),
      ).toBe(true),
    );
    // Typed into, so the user's: still empty and unsaved over the stored file.
    expect(screen.getByLabelText("policy editor")).toHaveValue("");
    expect(screen.getAllByTitle("Unsaved changes").length).toBeGreaterThan(0);
  });

  it("keeps a typed new file's draft when it is opened again by New file", async () => {
    stubAssistant("extra.yaml");
    const qc = makeQueryClient();
    renderWithProviders(<PoliciesPage />, { client: qc });
    await waitFor(() => expect(screen.getByText("active")).toBeInTheDocument());
    await newFile("extra.yaml");
    fireEvent.change(screen.getByLabelText("policy editor"), {
      target: { value: "mine" },
    });
    fireEvent.click(
      within(screen.getByTitle("extra.yaml")).getByTitle("Close tab"),
    );
    await waitFor(() => expect(screen.queryByTitle("extra.yaml")).toBeNull());
    await newFile("extra.yaml");
    expect(screen.getByLabelText("policy editor")).toHaveValue("mine");

    await askForChange();
    await waitFor(() =>
      expect(
        qc
          .getQueryData<{ name: string }[]>(["policy-files", PID])
          ?.some((f) => f.name === "extra.yaml"),
      ).toBe(true),
    );
    // Still the page's draft: the tab keeps its unsaved mark.
    expect(
      within(screen.getAllByTitle("extra.yaml")[0]).getByTitle(
        "Unsaved changes",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("policy editor")).toHaveValue("mine");
  });

  it("closes the bar when dismissed", async () => {
    stubAssistant();
    renderWithProviders(<PoliciesPage />);
    await askForChange();
    await waitFor(() => expect(marks()).toBe("2"));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Changed by the assistant")).toBeNull();
    expect(marks()).toBe("");
  });

  it("keeps a dismissed bar closed when the page is opened again", async () => {
    stubAssistant();
    const qc = makeQueryClient();
    const { unmount } = renderWithProviders(<PoliciesPage />, { client: qc });
    await askForChange();
    await screen.findByText("Changed by the assistant");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    unmount();

    renderWithProviders(<PoliciesPage />, { client: qc });
    await waitFor(() =>
      expect(screen.getByLabelText("policy editor")).toHaveValue(NEW),
    );
    expect(screen.queryByText("Changed by the assistant")).toBeNull();
  });
});

describe("PoliciesPage on a project with no policy file", () => {
  function stubBlank(assistantEnabled = true): void {
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: assistantEnabled,
        mode: "read_write",
        can_write: true,
        verified: true,
      },
      [`/v1/projects/${PID}/assistant/token`]: {
        token: "t",
        expires_at: "x",
        can_write: true,
      },
      [`/v1/assistant/projects/${PID}/turns`]: () =>
        sseResponse({ type: "RUN_FINISHED" }),
    });
  }

  beforeEach(() => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
    });
  });

  afterEach(() => {
    resetAssistant();
    vi.restoreAllMocks();
  });

  it("keeps loading, not flashing the usual panes, until the assistant's config is known", async () => {
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      // The config hasn't answered yet.
      [`/v1/projects/${PID}/assistant/config`]: () => new Promise(() => {}),
    });
    renderWithProviders(<PoliciesPage />);
    // The files are in (none), but which page to show isn't known yet.
    await waitFor(() =>
      expect(
        vi
          .mocked(window.fetch)
          .mock.calls.some(([u]) => String(u).endsWith("/policy-files")),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText("Loading policy…")).toBeInTheDocument();
    expect(screen.queryByText(/No file open/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull();
  });

  it("settles on the usual panes when the assistant's config fails", async () => {
    // Its refetch, started by the inspector's own observer, must not take the
    // page back to loading: that looped for as long as the endpoint failed.
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/assistant/config`]: () =>
        new Response("boom", { status: 500 }),
    });
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText(/No file open/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByText(/No file open/)).toBeInTheDocument();
    expect(screen.queryByText("Loading policy…")).toBeNull();
    expect(screen.queryByText("Write your first policy")).toBeNull();
    const configCalls = vi
      .mocked(window.fetch)
      .mock.calls.filter(([u]) => String(u).endsWith("/assistant/config"));
    expect(configCalls.length).toBeLessThan(5);
  });

  it("doesn't wait on the assistant's config for a user who can't edit", async () => {
    stubFetch({
      ...baseRoutes(),
      "/v1/orgs": [{ ...ORG, role: "member" }],
      [`/v1/projects/${PID}/policy-files`]: [],
      // Never answers: a viewer never gets the prompt, so it decides nothing.
      [`/v1/projects/${PID}/assistant/config`]: () => new Promise(() => {}),
    });
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText(/No file open/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading policy…")).toBeNull();
  });

  it("never takes a failed read of the files for a blank project", async () => {
    // A project that has its policy.yaml, whose files fail to load: the
    // prompt (or "write policy.yaml by hand") would replace that policy.
    const routes: Record<string, unknown> = {
      ...baseRoutes(),
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: true,
        mode: "read_write",
        can_write: true,
        verified: true,
      },
    };
    const files = routes[`/v1/projects/${PID}/policy-files`];
    delete routes[`/v1/projects/${PID}/policy-files`];
    stubFetch(routes);
    renderWithProviders(<PoliciesPage />);

    expect(
      await screen.findByText(
        "Couldn't load this project's policy files.",
        {},
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Write your first policy")).toBeNull();
    // Nothing to create or save with: no tree, no editor, no assistant.
    expect(screen.queryByRole("button", { name: /new file/i })).toBeNull();
    expect(screen.queryByLabelText("Message the agent")).toBeNull();
    expect(screen.queryByLabelText("policy editor")).toBeNull();

    // The files answer again, slowly: Try again loads, then shows them.
    let answer!: () => void;
    routes[`/v1/projects/${PID}/policy-files`] = () =>
      new Promise<Response>((resolve) => {
        answer = () => resolve(Response.json(files));
      });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading policy…")).toBeInTheDocument();
    act(() => answer());
    expect(
      await screen.findByLabelText("policy editor", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Write your first policy")).toBeNull();
  });

  it("opens on the centred prompt, the inspector hidden", async () => {
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText("Write your first policy", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull();
    // In read and write, the assistant saves once every check passes.
    expect(
      await screen.findByText(/saves it once every check passes/),
    ).toBeInTheDocument();
  });

  it("says the user saves the draft when the assistant only reads", async () => {
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: true,
        mode: "read_only",
        can_write: false,
        verified: true,
      },
    });
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText(
        /drafts the policy for you to save/,
        {},
        {
          timeout: 5000,
        },
      ),
    ).toBeInTheDocument();
  });

  it("keeps a big chat in the page after the first message", async () => {
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    await userEvent.type(
      await screen.findByLabelText("Message the agent", {}, { timeout: 5000 }),
      "support may refund up to 500{Enter}",
    );
    await waitFor(() =>
      expect(screen.queryByText("Write your first policy")).toBeNull(),
    );
    expect(
      screen.getByText("support may refund up to 500"),
    ).toBeInTheDocument();
    // No file yet: still no inspector, the chat is the page.
    expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull();
    // Typing carries on in the big chat's composer.
    expect(screen.getByLabelText("Message the agent")).toHaveFocus();
  });

  describe("when the last tab, a generated policy's, closes", () => {
    /** The blank routes, with an agent whose generated policy opens. */
    function stubBlankWithAgent(): void {
      stubBlank();
      const fetch = vi.mocked(window.fetch);
      const blank = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (input, init) =>
        String(input).split("?")[0] === `/v1/projects/${PID}/agents`
          ? Response.json([
              {
                id: "a1",
                name: "support_bot",
                agent_yaml: "name: support_bot\n",
                policy_yaml: "version: 1\n",
                system_md: "",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ])
          : blank(input, init),
      );
    }

    async function openThenCloseTheAgent() {
      await userEvent.click(
        await screen.findByRole(
          "button",
          { name: "support_bot" },
          { timeout: 5000 },
        ),
      );
      // The usual panes, the agent's policy in the editor.
      expect(
        await screen.findByText(/generated policy, read only/),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Resolved/ }),
      ).toBeInTheDocument();
      await userEvent.click(screen.getByTitle("Close tab"));
    }

    it("comes back to the centred prompt, with no chat yet", async () => {
      stubBlankWithAgent();
      renderWithProviders(<PoliciesPage />);
      await screen.findByText("Write your first policy", {}, { timeout: 5000 });
      await openThenCloseTheAgent();
      // It replaces the panel, so its texts fade in.
      expect(await screen.findByText("Write your first policy")).toHaveClass(
        "pg-fade-in",
      );
      expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull();
    });

    it("comes back to the big chat once the chat has started", async () => {
      stubBlankWithAgent();
      renderWithProviders(<PoliciesPage />);
      await userEvent.type(
        await screen.findByLabelText(
          "Message the agent",
          {},
          { timeout: 5000 },
        ),
        "hello{Enter}",
      );
      await waitFor(() =>
        expect(screen.queryByText("Write your first policy")).toBeNull(),
      );
      await openThenCloseTheAgent();
      // The big chat, alone again: the inspector hidden.
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull(),
      );
      expect(screen.getByText("hello")).toBeInTheDocument();
      expect(screen.queryByText("Write your first policy")).toBeNull();
    });
  });

  it("starts another blank project's prompt empty, never carrying a draft over", async () => {
    const PID2 = "proj-2";
    const config = {
      enabled: true,
      mode: "read_write",
      can_write: true,
      verified: true,
    };
    stubFetch({
      ...baseRoutes(),
      "/v1/orgs/org-a/projects": [
        { id: PID, name: "proj-1", org_id: ORG.id },
        { id: PID2, name: "proj-2", org_id: ORG.id },
      ],
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/assistant/config`]: config,
      [`/v1/projects/${PID2}/policy-files`]: [],
      [`/v1/projects/${PID2}/assistant/config`]: config,
    });
    // Both cached, so the switch shows no loading in between: only the key
    // keeps project 1's draft out of project 2's prompt.
    const qc = makeQueryClient();
    qc.setQueryData(["policy-files", PID2], []);
    qc.setQueryData(["assistant-config", PID2], config);
    renderWithProviders(<PoliciesPage />, { client: qc });
    const box = await screen.findByLabelText(
      "Message the agent",
      {},
      { timeout: 5000 },
    );
    await userEvent.type(box, "for project one");
    expect(box).toHaveValue("for project one");

    act(() => useActive.setState({ activeProjectId: PID2 }));
    await waitFor(() =>
      expect(screen.getByLabelText("Message the agent")).toHaveValue(""),
    );
    // Nothing on screen changes, so its texts just show, no fade.
    expect(screen.getByText("Write your first policy")).not.toHaveClass(
      "pg-fade-in",
    );
  });

  it("fades the prompt in where it replaces the page loading", async () => {
    // Not cached: "Loading policy…" shows first, then the prompt.
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    expect(screen.getByText("Loading policy…")).toBeInTheDocument();
    expect(
      await screen.findByText("Write your first policy", {}, { timeout: 5000 }),
    ).toHaveClass("pg-fade-in");
  });

  it("goes back to the centred prompt on a new chat", async () => {
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    await userEvent.type(
      await screen.findByLabelText("Message the agent", {}, { timeout: 5000 }),
      "hello{Enter}",
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "New chat" }),
    );
    // It replaces the big chat, so its texts fade in.
    expect(await screen.findByText("Write your first policy")).toHaveClass(
      "pg-fade-in",
    );
  });

  describe("keeps what is typed when a composer replaces another", () => {
    function blankRoutes(): Record<string, unknown> {
      return {
        ...baseRoutes(),
        [`/v1/projects/${PID}/policy-files`]: [],
        [`/v1/projects/${PID}/assistant/config`]: {
          enabled: true,
          mode: "read_write",
          can_write: true,
          verified: true,
        },
        [`/v1/projects/${PID}/assistant/token`]: {
          token: "t",
          expires_at: "x",
          can_write: true,
        },
      };
    }

    it("gives a refused first message back in the big chat's composer", async () => {
      const routes = blankRoutes();
      // The message reaches the chat, then the assistant refuses it.
      routes[`/v1/assistant/projects/${PID}/turns`] = () =>
        new Response(JSON.stringify({ detail: "busy" }), { status: 409 });
      stubFetch(routes);
      renderWithProviders(<PoliciesPage />);
      await userEvent.type(
        await screen.findByLabelText(
          "Message the agent",
          {},
          { timeout: 5000 },
        ),
        "write it{Enter}",
      );
      // The big chat has taken over from the prompt, and has the text back.
      await waitFor(() =>
        expect(screen.getByLabelText("Message the agent")).toHaveValue(
          "write it",
        ),
      );
      expect(screen.queryByText("Write your first policy")).toBeNull();
    });

    it("keeps a reply typed in the big chat once the panel takes it over", async () => {
      const routes = blankRoutes();
      const encoder = new TextEncoder();
      let turn!: ReadableStreamDefaultController<Uint8Array>;
      routes[`/v1/assistant/projects/${PID}/turns`] = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              turn = c;
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      stubFetch(routes);
      renderWithProviders(<PoliciesPage />);
      await userEvent.type(
        await screen.findByLabelText(
          "Message the agent",
          {},
          { timeout: 5000 },
        ),
        "write it{Enter}",
      );
      await waitFor(() =>
        expect(screen.queryByText("Write your first policy")).toBeNull(),
      );
      // Typed while the first file's turn streams, the caret then moved back
      // to after "and".
      const big =
        screen.getByLabelText<HTMLTextAreaElement>("Message the agent");
      await userEvent.type(big, "and more");
      big.setSelectionRange(3, 3);
      fireEvent.select(big);

      // The first file is saved: the panel takes the chat over.
      routes[`/v1/projects/${PID}/policy-files`] = [
        { ...file("policy.yaml", "import: [ caps.yaml ]\n"), text_hash: "h1" },
      ];
      await act(async () => {
        const event = {
          type: "CUSTOM",
          name: "change",
          value: {
            change_id: "chg_kept",
            summary: "A first policy",
            files: [
              { name: "policy.yaml", before_hash: null, after_hash: "h1" },
            ],
            checks: [],
          },
        };
        turn.enqueue(
          encoder.encode(
            `data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify({ type: "RUN_FINISHED" })}\n\n`,
          ),
        );
        turn.close();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(
        await screen.findByRole(
          "button",
          { name: /Resolved/ },
          { timeout: 5000 },
        ),
      ).toBeInTheDocument();
      const panel =
        screen.getByLabelText<HTMLTextAreaElement>("Message the agent");
      expect(panel).toHaveValue("and more");
      // Focused, its caret where it was, not at the start.
      expect(panel).toHaveFocus();
      expect([panel.selectionStart, panel.selectionEnd]).toEqual([3, 3]);
    });
  });

  it("brings the inspector, the chat in it, once the first file appears", async () => {
    const routes: Record<string, unknown> = {
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: true,
        mode: "read_write",
        can_write: true,
        verified: true,
      },
      [`/v1/projects/${PID}/assistant/token`]: {
        token: "t",
        expires_at: "x",
        can_write: true,
      },
    };
    // The assistant saves policy.yaml, then says so with its change event.
    routes[`/v1/assistant/projects/${PID}/turns`] = () => {
      routes[`/v1/projects/${PID}/policy-files`] = [
        { ...file("policy.yaml", "import: [ caps.yaml ]\n"), text_hash: "h1" },
      ];
      return sseResponse(
        {
          type: "CUSTOM",
          name: "change",
          value: {
            change_id: "chg_first",
            summary: "A first policy",
            files: [
              { name: "policy.yaml", before_hash: null, after_hash: "h1" },
            ],
            checks: [],
          },
        },
        { type: "RUN_FINISHED" },
      );
    };
    stubFetch(routes);
    renderWithProviders(<PoliciesPage />);
    await userEvent.type(
      await screen.findByLabelText("Message the agent", {}, { timeout: 5000 }),
      "write it{Enter}",
    );
    expect(
      await screen.findByRole(
        "button",
        { name: /Resolved/ },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    // The chat carried on in the Assistant tab, and so did the typing.
    expect(screen.getByText("write it")).toBeInTheDocument();
    expect(screen.getByLabelText("Message the agent")).toHaveFocus();
  });

  it("sends a starter in one click", async () => {
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "What is a policy?" },
        { timeout: 5000 },
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("Write your first policy")).toBeNull(),
    );
    expect(screen.getByText("What is a policy?")).toBeInTheDocument();
  });

  it("opens an empty policy.yaml to write by hand", async () => {
    stubBlank();
    renderWithProviders(<PoliciesPage />);
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /write policy\.yaml by hand/ },
        { timeout: 5000 },
      ),
    );
    expect(await screen.findByLabelText("policy editor")).toHaveValue("");
    expect(screen.queryByText("Write your first policy")).toBeNull();
  });

  it("keeps the usual panes when the assistant is off", async () => {
    stubBlank(false);
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByRole("button", { name: /Resolved/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Write your first policy")).toBeNull();
  });

  it("keeps the usual panes when the organization turned the assistant off", async () => {
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy-files`]: [],
      // The platform runs it, the organization's setting is off.
      [`/v1/projects/${PID}/assistant/config`]: {
        enabled: true,
        mode: "off",
        can_write: false,
        verified: true,
      },
    });
    renderWithProviders(<PoliciesPage />);
    expect(
      await screen.findByText(/No file open/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Write your first policy")).toBeNull();
  });
});

describe("PoliciesPage lints while the file is edited", () => {
  const SAVED_LINT = "the saved version's lint";
  const PREVIEW_LINT = "the draft's lint";

  function lint(message: string) {
    return {
      code: "unknown-tool",
      severity: "info",
      message,
      source: "policy.yaml",
      tier: null,
      tool: null,
      role: null,
    };
  }

  beforeEach(() => {
    act(() => {
      useActive.setState({ activeOrgId: ORG.id, activeProjectId: PID });
    });
    stubFetch({
      ...baseRoutes(),
      [`/v1/projects/${PID}/policy/check`]: {
        ok: true,
        lints: [lint(SAVED_LINT)],
      },
      [`/v1/projects/${PID}/policy/preview`]: {
        resolved: { default: { tools: {} } },
        matrix: null,
        lints: [lint(PREVIEW_LINT)],
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the saved version's lints with no edit, the preview's after", async () => {
    renderWithProviders(<PoliciesPage />);
    expect(await screen.findByText(SAVED_LINT)).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("policy editor"), {
      target: { value: "import: [ caps.yaml ]\n# edited\n" },
    });
    expect(
      await screen.findByText(PREVIEW_LINT, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(SAVED_LINT)).toBeNull();
  });

  it("shows only the parse error while the draft doesn't parse", async () => {
    renderWithProviders(<PoliciesPage />);
    expect(await screen.findByText(SAVED_LINT)).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("policy editor"), {
      target: { value: "import: [ caps.yaml\n" },
    });
    await waitFor(() => expect(screen.queryByText(SAVED_LINT)).toBeNull());
    expect(screen.queryByText(PREVIEW_LINT)).toBeNull();
  });
});
