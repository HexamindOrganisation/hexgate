/**
 * FileTree tests — the flat file list renders as a nested tree with the entry
 * `policy.yaml` pinned, rows select / mark dirty, folders collapse, and the
 * new-file + delete affordances behave (including the "already exists → open"
 * shortcut and the entry file having no delete).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

import { agentPolicyTab } from "@/lib/agent_policies";
import type { PolicyFileRead } from "@/lib/api";
import { useUi } from "@/lib/ui";
import { FileTree } from "./FileTree";
import { renderWithProviders } from "@/test/render";

function file(name: string): PolicyFileRead {
  return {
    name,
    content: "x",
    content_hash: "h",
    text_hash: "t",
    updated_at: "t",
  };
}

const FILES = [file("policy.yaml"), file("caps/refunds.yaml")];

/** Confirms the delete the tree's trash button asked for. */
async function confirmDelete() {
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
}

function renderTree(props: Partial<Parameters<typeof FileTree>[0]> = {}) {
  const onSelect = vi.fn();
  const onNewFile = vi.fn();
  const onAddFolder = vi.fn();
  const onRemoveFolder = vi.fn();
  const onRename = vi.fn();
  renderWithProviders(
    <FileTree
      files={FILES}
      emptyFolders={[]}
      selected="policy.yaml"
      onSelect={onSelect}
      onNewFile={onNewFile}
      onAddFolder={onAddFolder}
      onRemoveFolder={onRemoveFolder}
      onRename={onRename}
      projectId="p1"
      canManage
      dirtyKeys={new Set(["caps/refunds.yaml"])}
      {...props}
    />,
  );
  return { onSelect, onNewFile, onAddFolder, onRemoveFolder, onRename };
}

afterEach(() => {
  vi.restoreAllMocks();
  useUi.setState({ treeCollapsed: false });
});

describe("FileTree", () => {
  it("nests folders and pins the entry file, showing a dirty dot", () => {
    renderTree();
    expect(screen.getByText("policy.yaml")).toBeInTheDocument();
    expect(screen.getByText("caps")).toBeInTheDocument(); // derived folder
    expect(screen.getByText("refunds.yaml")).toBeInTheDocument();
    // The dirty file carries an "Unsaved changes" marker.
    expect(screen.getByTitle("Unsaved changes")).toBeInTheDocument();
  });

  it("folds the tree from its header, for a viewer too", async () => {
    renderTree({ canManage: false });
    await userEvent.click(
      screen.getByRole("button", { name: "Hide the files" }),
    );
    expect(useUi.getState().treeCollapsed).toBe(true);
  });

  it("selects a file on click", async () => {
    const { onSelect } = renderTree();
    await userEvent.click(screen.getByText("refunds.yaml"));
    expect(onSelect).toHaveBeenCalledWith("caps/refunds.yaml");
  });

  it("collapses a folder, hiding its children", async () => {
    renderTree();
    expect(screen.getByText("refunds.yaml")).toBeInTheDocument();
    await userEvent.click(screen.getByText("caps"));
    expect(screen.queryByText("refunds.yaml")).not.toBeInTheDocument();
  });

  it("adds a new file via the input + Enter", async () => {
    const { onNewFile } = renderTree();
    await userEvent.click(screen.getByRole("button", { name: "New file" }));
    const input = screen.getByPlaceholderText(/e\.g\./i);
    await userEvent.type(input, "caps/new.yaml{Enter}");
    expect(onNewFile).toHaveBeenCalledWith("caps/new.yaml");
  });

  it("opens an existing file instead of re-creating it", async () => {
    const { onNewFile, onSelect } = renderTree();
    await userEvent.click(screen.getByRole("button", { name: "New file" }));
    const input = screen.getByPlaceholderText(/e\.g\./i);
    await userEvent.type(input, "policy.yaml{Enter}");
    expect(onNewFile).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith("policy.yaml");
  });

  it("asks before deleting, and deletes nothing on Cancel", async () => {
    const spy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    renderTree();
    await userEvent.click(screen.getByTitle("Delete caps/refunds.yaml"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete caps/refunds.yaml?");
    expect(dialog).toHaveTextContent("no undo");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // Only the dry run asked first, nothing deleted.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain("dry_run=true");
  });

  it("deletes a stored non-entry file once confirmed", async () => {
    const spy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    renderTree();
    await userEvent.click(screen.getByTitle("Delete caps/refunds.yaml"));
    await confirmDelete();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    // The dry run, then the delete itself.
    const url = String(spy.mock.calls[1][0]);
    expect(url).toMatch(/\/policy-files\/caps\/refunds\.yaml$/);
    expect(spy.mock.calls[1][1]?.method).toBe("DELETE");
  });

  it("says at once what the server would refuse, with no confirm", async () => {
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("t");
    const spy = vi.spyOn(window, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            detail: "file 'caps/refunds.yaml' is still imported; not deleted",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        ),
    );
    renderTree();
    await userEvent.click(screen.getByTitle("Delete caps/refunds.yaml"));
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith(
        "file 'caps/refunds.yaml' is still imported; not deleted",
      ),
    );
    // Asked as a dry run, once: nothing deleted, no confirm.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain("dry_run=true");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens no confirm when the server can't be asked", async () => {
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("t");
    vi.spyOn(window, "fetch").mockRejectedValue(new TypeError("offline"));
    renderTree();
    await userEvent.click(screen.getByTitle("Delete caps/refunds.yaml"));
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith(
        "Could not delete caps/refunds.yaml",
      ),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("gives the entry file no delete button", () => {
    renderTree();
    expect(screen.queryByTitle("Delete policy.yaml")).not.toBeInTheDocument();
  });

  it("hides new-file + delete when the caller can't manage", () => {
    renderTree({ canManage: false });
    expect(
      screen.queryByRole("button", { name: /new file/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTitle("Delete caps/refunds.yaml"),
    ).not.toBeInTheDocument();
  });

  it("shows the empty state with no files", () => {
    renderTree({ files: [] });
    expect(screen.getByText(/No files yet/i)).toBeInTheDocument();
  });

  it("surfaces a delete refused after its confirm via a toast", async () => {
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("t");
    // The dry run says it would go; by the delete, it has been imported since.
    vi.spyOn(window, "fetch").mockImplementation(async (input) =>
      String(input).includes("dry_run=true")
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ detail: "still imported" }), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          }),
    );
    renderTree();
    await userEvent.click(screen.getByTitle("Delete caps/refunds.yaml"));
    await confirmDelete();
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith("still imported"),
    );
  });

  it("badges the entry file", () => {
    renderTree();
    expect(screen.getByText("entry")).toBeInTheDocument();
    expect(
      screen.getByTitle("The file the resolver starts from"),
    ).toBeInTheDocument();
  });

  it("creates a folder via the new-folder input", async () => {
    const { onAddFolder } = renderTree();
    await userEvent.click(screen.getByRole("button", { name: "New folder" }));
    await userEvent.type(
      screen.getByLabelText("New folder name"),
      "team_a{Enter}",
    );
    expect(onAddFolder).toHaveBeenCalledWith("team_a");
  });

  it("creates a subfolder via a folder's new-folder button", async () => {
    const { onAddFolder } = renderTree(); // caps/ exists (holds refunds.yaml)
    await userEvent.click(screen.getByTitle("New folder in caps"));
    const input = screen.getByLabelText("New folder name");
    expect(input).toHaveValue(""); // an inline row under caps, leaf name only
    await userEvent.type(input, "archived{Enter}");
    expect(onAddFolder).toHaveBeenCalledWith("caps/archived");
  });

  it("keeps a collapsed parent expanded after adding a subfolder", async () => {
    renderTree(); // caps/ holds refunds.yaml
    await userEvent.click(screen.getByText("caps")); // collapse it
    expect(screen.queryByText("refunds.yaml")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTitle("New folder in caps"));
    await userEvent.type(
      screen.getByLabelText("New folder name"),
      "sub{Enter}",
    );
    // caps stays open after the row commits, so its contents stay visible.
    expect(screen.getByText("refunds.yaml")).toBeInTheDocument();
  });

  it("cancels the new-folder row on Escape without creating one", async () => {
    const { onAddFolder } = renderTree();
    await userEvent.click(screen.getByRole("button", { name: "New folder" }));
    const input = screen.getByLabelText("New folder name");
    await userEvent.type(input, "scratch{Escape}");
    // Escape closes the row (and the trailing blur must not commit it).
    expect(screen.queryByLabelText("New folder name")).not.toBeInTheDocument();
    expect(onAddFolder).not.toHaveBeenCalled();
  });

  it("renders a remembered empty folder and lets it be removed", async () => {
    const { onRemoveFolder } = renderTree({ emptyFolders: ["scratch"] });
    expect(screen.getByText("scratch")).toBeInTheDocument();
    await userEvent.click(screen.getByTitle("Remove empty folder scratch"));
    expect(onRemoveFolder).toHaveBeenCalledWith("scratch");
  });

  it("has no remove button on a folder that holds files", () => {
    renderTree(); // caps/ holds refunds.yaml
    expect(
      screen.queryByTitle("Remove empty folder caps"),
    ).not.toBeInTheDocument();
  });

  it("renames a clean file via the pencil + Enter", async () => {
    // refunds.yaml is clean here (only policy.yaml dirty), so rename is allowed.
    const { onRename } = renderTree({ dirtyKeys: new Set(["policy.yaml"]) });
    await userEvent.click(screen.getByTitle("Rename caps/refunds.yaml"));
    const input = screen.getByLabelText("Rename caps/refunds.yaml");
    await userEvent.clear(input);
    await userEvent.type(input, "caps/refund.yaml{Enter}");
    expect(onRename).toHaveBeenCalledWith(
      "caps/refunds.yaml",
      "caps/refund.yaml",
    );
  });

  it("dispatches rename exactly once on Enter (no blur double-fire)", async () => {
    const { onRename } = renderTree({ dirtyKeys: new Set(["policy.yaml"]) });
    await userEvent.click(screen.getByTitle("Rename caps/refunds.yaml"));
    const input = screen.getByLabelText("Rename caps/refunds.yaml");
    await userEvent.clear(input);
    // Enter commits + unmounts the input; its blur must not fire a 2nd rename.
    await userEvent.type(input, "caps/refund.yaml{Enter}");
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it("bars rename on the entry file and on dirty files", () => {
    // policy.yaml is entry; caps/refunds.yaml is dirty (default set).
    renderTree();
    expect(screen.queryByTitle("Rename policy.yaml")).not.toBeInTheDocument();
    expect(
      screen.queryByTitle("Rename caps/refunds.yaml"),
    ).not.toBeInTheDocument();
  });

  it("moves a file to the root when dropped on the empty area", async () => {
    const { onRename } = renderTree({ dirtyKeys: new Set(["policy.yaml"]) });
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (k: string, v: string) => data.set(k, v),
      getData: (k: string) => data.get(k) ?? "",
    };
    const leaf = screen.getByText("refunds.yaml");
    fireEvent.dragStart(leaf, { dataTransfer });
    // The scrollable list area is the root drop zone.
    const zone = leaf.closest(".scrollbar-thin")!;
    fireEvent.dragOver(zone, { dataTransfer });
    fireEvent.drop(zone, { dataTransfer });
    expect(onRename).toHaveBeenCalledWith("caps/refunds.yaml", "refunds.yaml");
  });

  describe("agents' own policies", () => {
    it("lists them under the files, and opens one on a click or a key", () => {
      const { onSelect } = renderTree({
        files: [],
        agents: ["admin_bot", "support_bot"],
        selected: agentPolicyTab("support_bot"),
      });
      expect(screen.getByText("Generated policies")).toBeInTheDocument();
      const support = screen.getByRole("button", { name: "support_bot" });
      expect(support.className).toContain("bg-primary/10");
      fireEvent.click(screen.getByRole("button", { name: "admin_bot" }));
      expect(onSelect).toHaveBeenCalledWith(agentPolicyTab("admin_bot"));
      fireEvent.keyDown(support, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith(agentPolicyTab("support_bot"));
      onSelect.mockClear();
      fireEvent.keyDown(support, { key: " " });
      expect(onSelect).toHaveBeenCalledWith(agentPolicyTab("support_bot"));
      // Another key opens nothing.
      onSelect.mockClear();
      fireEvent.keyDown(support, { key: "a" });
      expect(onSelect).not.toHaveBeenCalled();
    });

    it("claims neither, folded with no dot, while the files are unknown", () => {
      renderTree({
        files: [],
        agents: ["support_bot"],
        agentPoliciesEnforced: null,
      });
      expect(
        screen.getByRole("button", { name: /Generated policies/ }),
      ).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("img", { name: /Enforced|Not enforced/ }),
      ).toBeNull();
    });

    it("shows nothing with no agent", () => {
      renderTree();
      expect(screen.queryByText("Generated policies")).toBeNull();
    });
  });
});
