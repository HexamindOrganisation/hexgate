/** The declared-vs-observed `ctx.*` comparison and its section. The markers
 * must never claim more than the data shows: no contract, no markers; no
 * evidence, no "not seen".
 *
 * Fixtures carry key names and types only, never attribute values: the API
 * returns none, and nothing here should start rendering one. */

import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  compareAttributes,
  ContextAttributesSection,
  type ObservedAttributes,
} from "@/components/agents/ContextAttributes";
import type {
  AttributeSpec,
  AttributesSchema,
  ContextAttributesHistory,
  ObservedAttributeKey,
} from "@/lib/api";
import { renderWithProviders } from "@/test/render";

const LAST_SEEN = "2026-12-13T10:00:00Z";

function spec(overrides: Partial<AttributeSpec> = {}): AttributeSpec {
  return {
    type: "string",
    required: false,
    enum: null,
    description: null,
    ...overrides,
  };
}

function contract(...keys: string[]): AttributesSchema {
  return { attributes: Object.fromEntries(keys.map((k) => [k, spec()])) };
}

function seen(
  key: string,
  overrides: Partial<ObservedAttributeKey> = {},
): ObservedAttributeKey {
  return {
    key,
    types: ["string"],
    runs: 1,
    share: 0.5,
    last_seen: LAST_SEEN,
    ...overrides,
  };
}

function history(
  keys: ObservedAttributeKey[],
  overrides: Partial<ContextAttributesHistory> = {},
): ContextAttributesHistory {
  return {
    agent: "support_bot",
    window: "7d",
    runs_total: 4,
    runs_without_attributes: 0,
    unparsable_rows: 0,
    keys,
    keys_truncated: false,
    recent: [],
    ...overrides,
  };
}

function loaded(h: ContextAttributesHistory): ObservedAttributes {
  return { history: h, error: false };
}

describe("compareAttributes", () => {
  it("U1: puts no marker on any row without a contract", () => {
    const rows = compareAttributes(null, history([seen("a"), seen("b")]));
    expect(rows.map((r) => r.key)).toEqual(["a", "b"]);
    expect(rows.every((r) => r.drift === null)).toBe(true);
  });

  it("U2: marks both kinds of drift, contract rows first", () => {
    const rows = compareAttributes(
      contract("a", "b"),
      history([seen("a"), seen("c")]),
    );
    expect(rows.map((r) => [r.key, r.drift])).toEqual([
      ["a", null],
      ["b", "not-seen"],
      ["c", "undeclared"],
    ]);
  });

  it("U3: treats an empty contract as 'sends none'", () => {
    const rows = compareAttributes(contract(), history([seen("a")]));
    expect(rows).toHaveLength(1);
    expect(rows[0].drift).toBe("undeclared");
  });

  it("U4: claims nothing 'not seen' with no runs", () => {
    const rows = compareAttributes(
      contract("a"),
      history([], { runs_total: 0 }),
    );
    expect(rows[0].drift).toBeNull();
  });

  it("U5: claims nothing 'not seen' when the server truncated keys", () => {
    const rows = compareAttributes(
      contract("a"),
      history([seen("b")], { keys_truncated: true }),
    );
    expect(rows.find((r) => r.key === "a")?.drift).toBeNull();
  });

  it("U5b: claims nothing 'not seen' when some bags were unreadable", () => {
    const rows = compareAttributes(
      contract("a"),
      history([seen("b")], { unparsable_rows: 1 }),
    );
    expect(rows.find((r) => r.key === "a")?.drift).toBeNull();
  });

  it("U8: lists observed keys named like Object.prototype members", () => {
    const rows = compareAttributes(
      contract("a"),
      history([seen("a"), seen("constructor"), seen("toString")]),
    );
    expect(rows.map((r) => [r.key, r.drift])).toEqual([
      ["a", null],
      ["constructor", "undeclared"],
      ["toString", "undeclared"],
    ]);
  });

  it("U6: shows the contract unmarked while the history isn't loaded", () => {
    const rows = compareAttributes(contract("a"), undefined);
    expect(rows).toEqual([
      { key: "a", declared: spec(), observed: null, drift: null },
    ]);
  });

  it("U7: keeps contract order, then the server's order for extras", () => {
    const rows = compareAttributes(
      contract("z", "a"),
      history([seen("y", { runs: 9 }), seen("b", { runs: 2 })]),
    );
    expect(rows.map((r) => r.key)).toEqual(["z", "a", "y", "b"]);
  });
});

describe("ContextAttributesSection", () => {
  it("R1: with no contract, says so and links to the docs", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={null}
        unregistered={false}
        observed={loaded(history([seen("tenant")]))}
      />,
    );
    expect(screen.getByText("No contract declared.")).toBeInTheDocument();
    const link = screen.getByRole("link", {
      name: /declare caller attributes/i,
    });
    expect(link.getAttribute("href")).toMatch(
      /\/sdk#declaring-caller-attributes$/,
    );
    expect(screen.queryByText(/not declared|not seen/)).toBeNull();
    // The header holds only the title: no count badge without a contract.
    const header = screen.getByText("Context attributes").parentElement!;
    expect(header.textContent).toBe("Context attributes");
  });

  it("R2: shows a declared key's type, required, enum and description", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={{
          attributes: {
            tier: spec({
              required: true,
              enum: ["free", "pro"],
              description: "The caller's plan.",
            }),
          },
        }}
        unregistered={false}
      />,
    );
    expect(screen.getByText("tier")).toBeInTheDocument();
    expect(screen.getByText("string")).toBeInTheDocument();
    expect(screen.getByText("required")).toBeInTheDocument();
    expect(screen.getByText("free | pro")).toBeInTheDocument();
    expect(screen.getByText("The caller's plan.")).toBeInTheDocument();
  });

  it("R3: formats the share and titles last-seen with the absolute time", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={contract("rare", "common")}
        unregistered={false}
        observed={loaded(
          history([
            seen("common", { share: 0.98 }),
            seen("rare", { share: 0.004 }),
          ]),
        )}
      />,
    );
    expect(screen.getByText("<1%")).toBeInTheDocument();
    expect(screen.getByText("98%")).toBeInTheDocument();
    const lastSeen = screen.getAllByTitle(new Date(LAST_SEEN).toLocaleString());
    expect(lastSeen).toHaveLength(2);
  });

  it("R4: explains the 'other' type", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={null}
        unregistered={false}
        observed={loaded(history([seen("score", { types: ["other"] })]))}
      />,
    );
    expect(screen.getByText("other")).toHaveAttribute(
      "title",
      "Not a contract type (float, null, object or mixed array)",
    );
  });

  it("R5: keeps the declared rows when the history fails", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={contract("tenant")}
        unregistered={false}
        observed={{ history: undefined, error: true }}
      />,
    );
    expect(screen.getByText("tenant")).toBeInTheDocument();
    expect(
      screen.getByText("Couldn't load the observed attributes."),
    ).toBeInTheDocument();
  });

  it("R6: says the markers are off when keys were truncated", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={contract("tenant")}
        unregistered={false}
        observed={loaded(
          history([seen("other_key")], { keys_truncated: true }),
        )}
      />,
    );
    expect(
      screen.getByText(
        "Showing the most frequent keys only; 'not seen' markers are off.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/not seen in/)).toBeNull();
  });

  it("R6b: says the markers are off when some bags were unreadable", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={contract("tenant")}
        unregistered={false}
        observed={loaded(history([seen("other_key")], { unparsable_rows: 1 }))}
      />,
    );
    expect(
      screen.getByText(
        "Some bags were unreadable; 'not seen' markers are off.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/not seen in/)).toBeNull();
  });

  it("R7: counts empty and unreadable bags in the footer, only when any", () => {
    const { unmount } = renderWithProviders(
      <ContextAttributesSection
        declared={null}
        unregistered={false}
        observed={loaded(
          history([], { unparsable_rows: 2, runs_without_attributes: 3 }),
        )}
      />,
    );
    expect(
      screen.getByText(
        "4 runs in the last 7 days · 3 sent no attributes · 2 unreadable (truncated) bags skipped",
      ),
    ).toBeInTheDocument();
    unmount();

    renderWithProviders(
      <ContextAttributesSection
        declared={null}
        unregistered={false}
        observed={loaded(history([]))}
      />,
    );
    expect(screen.getByText("4 runs in the last 7 days")).toBeInTheDocument();
  });

  it("R8: has no Observed column when no history is passed", () => {
    renderWithProviders(
      <ContextAttributesSection
        declared={contract("tenant")}
        unregistered={false}
      />,
    );
    expect(screen.getByRole("columnheader", { name: "Key" })).toBeVisible();
    expect(screen.queryByRole("columnheader", { name: "Observed" })).toBeNull();
  });
});
