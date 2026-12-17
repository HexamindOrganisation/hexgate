import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { Collapse } from "./Collapse";

const shell = () => screen.queryByText("banner")?.parentElement?.parentElement;

afterEach(() => vi.useRealTimers());

describe("Collapse", () => {
  it("shows what is open from the start, without unfolding it", () => {
    render(<Collapse open>{<p>banner</p>}</Collapse>);
    expect(shell()?.style.gridTemplateRows).toBe("1fr");
    expect(shell()?.getAttribute("aria-hidden")).toBeNull();
  });

  it("renders nothing closed from the start", () => {
    render(<Collapse open={false}>{<p>banner</p>}</Collapse>);
    expect(screen.queryByText("banner")).toBeNull();
  });

  it("folds away, then unmounts, when it closes", () => {
    vi.useFakeTimers();
    const { rerender } = render(<Collapse open>{<p>banner</p>}</Collapse>);
    rerender(<Collapse open={false}>{<p>banner</p>}</Collapse>);
    act(() => vi.advanceTimersByTime(20));
    // Still there, folding: what is below slides up rather than jumps.
    expect(shell()?.style.gridTemplateRows).toBe("0fr");
    expect(shell()?.getAttribute("aria-hidden")).toBe("true");
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByText("banner")).toBeNull();
  });

  it("mounts folded, then unfolds, when it opens", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Collapse open={false}>{<p>banner</p>}</Collapse>,
    );
    rerender(<Collapse open>{<p>banner</p>}</Collapse>);
    expect(shell()?.style.gridTemplateRows).toBe("0fr");
    act(() => vi.advanceTimersByTime(50));
    expect(shell()?.style.gridTemplateRows).toBe("1fr");
  });
});
