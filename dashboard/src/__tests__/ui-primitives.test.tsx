import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";

// This suite renders repeatedly within a describe block; without an explicit
// cleanup the previous tree stays mounted and queries match twice.
afterEach(cleanup);
import { CommandPalette, DataTable, Disclosure, ErrorState, Skeleton, StatusBadge, TextDiff, diffLines, toStatus, type Command } from "../components/ui";
import { buildTimeline } from "../features/runs/RunTimeline";
import { RunGraph } from "../features/runs/RunGraph";

describe("StatusBadge", () => {
  it("always carries text, never color alone", () => {
    render(<StatusBadge status="failed">failed</StatusBadge>);
    // The dot is decorative; the accessible signal must be the text.
    expect(screen.getByText("failed")).toBeDefined();
  });

  it("maps unknown engine statuses onto the semantic token set", () => {
    expect(toStatus("in_progress")).toBe("running");
    expect(toStatus("crashed")).toBe("danger");
    expect(toStatus("dead_end")).toBe("paused");
    // An unrecognised status degrades to idle rather than rendering unstyled.
    expect(toStatus("something-new")).toBe("idle");
  });
});

describe("DataTable", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const columns = [{ key: "id", header: "Id", render: (row: { id: string }) => row.id }];

  it("moves focus with arrow keys and activates with Enter", () => {
    const onActivate = vi.fn();
    render(<DataTable caption="Runs" columns={columns} rows={rows} rowKey={(row) => row.id} onActivate={onActivate} />);
    const first = screen.getByLabelText("Open a");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByLabelText("Open b"));
    fireEvent.keyDown(screen.getByLabelText("Open b"), { key: "Enter" });
    expect(onActivate).toHaveBeenCalledWith({ id: "b" });
  });

  it("renders an empty state instead of a bare table", () => {
    render(<DataTable caption="Runs" columns={columns} rows={[]} rowKey={(row) => row.id} />);
    expect(screen.getByRole("status").textContent).toContain("No runs");
  });
});

describe("CommandPalette", () => {
  const base: Command[] = [
    { id: "go", label: "Go to overview", run: vi.fn() },
    { id: "cancel", label: "Cancel run", destructive: true, run: vi.fn() },
  ];

  it("runs a safe command on Enter", () => {
    const run = vi.fn();
    render(<CommandPalette open commands={[{ id: "go", label: "Go to overview", run }]} onClose={vi.fn()} />);
    fireEvent.keyDown(screen.getByLabelText("Command search"), { key: "Enter" });
    expect(run).toHaveBeenCalled();
  });

  it("requires a second Enter before running a destructive command", () => {
    const run = vi.fn();
    const commands: Command[] = [{ id: "cancel", label: "Cancel run", destructive: true, run }];
    render(<CommandPalette open commands={commands} onClose={vi.fn()} />);
    const input = screen.getByLabelText("Command search");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("destructive");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("filters commands by query", () => {
    render(<CommandPalette open commands={base} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Command search"), { target: { value: "cancel" } });
    expect(screen.queryByText("Go to overview")).toBeNull();
    expect(screen.getByText("Cancel run")).toBeDefined();
  });
});

describe("loading, error, and disclosure states", () => {
  it("announces loading politely", () => {
    render(<Skeleton rows={2} label="Loading runs" />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.textContent).toContain("Loading runs");
  });

  it("surfaces errors as alerts with a retry affordance", () => {
    const onRetry = vi.fn();
    render(<ErrorState title="Could not load" error={new Error("boom")} onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("boom");
    fireEvent.click(screen.getByText("Retry"));
    expect(onRetry).toHaveBeenCalled();
  });

  it("keeps sensitive content collapsed by default", () => {
    render(<Disclosure summary="Prompt" tone="sensitive"><span>secret text</span></Disclosure>);
    expect(document.querySelector("details")?.hasAttribute("open")).toBe(false);
    expect(screen.getByText("sensitive")).toBeDefined();
  });
});

describe("diff", () => {
  it("marks added and removed lines without relying on color", () => {
    render(<TextDiff before={"a\nb"} after={"a\nc"} />);
    expect(screen.getByText("removed")).toBeDefined();
    expect(screen.getByText("added")).toBeDefined();
  });

  it("computes a line diff via longest common subsequence", () => {
    expect(diffLines(["a", "b", "c"], ["a", "c"])).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "same", text: "c" },
    ]);
  });
});

describe("timeline projection", () => {
  it("pairs start and settle events into spans", () => {
    const spans = buildTimeline([
      { ts: "2026-07-25T10:00:00.000Z", type: "unit_started", key: "draft" },
      { ts: "2026-07-25T10:00:30.000Z", type: "unit_succeeded", key: "draft" },
    ]);
    expect(spans).toEqual([{ id: "draft", status: "succeeded", startedAt: Date.parse("2026-07-25T10:00:00.000Z"), endedAt: Date.parse("2026-07-25T10:00:30.000Z"), attempts: 1 }]);
  });

  it("clamps a still-running unit to now so a stuck unit stays visible", () => {
    const now = Date.parse("2026-07-25T10:05:00.000Z");
    const spans = buildTimeline([{ ts: "2026-07-25T10:00:00.000Z", type: "unit_started", key: "stuck" }], now);
    expect(spans[0]).toMatchObject({ id: "stuck", status: "running", endedAt: now });
  });

  it("ignores events with no unit key or timestamp", () => {
    expect(buildTimeline([{ type: "flow_started" }, { ts: "not-a-date", type: "unit_started", key: "x" }])).toEqual([]);
  });
});

describe("run graph", () => {
  it("shows a unit's runtime, model, and reasoning-effort badges", () => {
    render(<RunGraph nodes={[{
      id: "outline", status: "running", attempts: 1,
      actualRuntime: "codex", actualModel: "gpt-5.6-terra", actualModelReasoningEffort: "high",
      historical: false,
    }]} onSelect={() => {}} />);
    expect(screen.getByText("codex")).toBeDefined();
    expect(screen.getByText("gpt-5.6-terra")).toBeDefined();
    expect(screen.getByText("high effort")).toBeDefined();
  });

  it("groups units into template-defined phase lanes and filters a selected phase", () => {
    const nodes = [
      { id: "brief", phase: "specify", status: "succeeded", attempts: 1, historical: false },
      { id: "draft", phase: "write", status: "running", attempts: 1, historical: false },
    ];
    const phases = [{ id: "specify", title: "Specify" }, { id: "write", title: "Write" }];
    const { rerender } = render(<RunGraph nodes={nodes} phases={phases} onSelect={() => {}} />);
    expect(screen.getByRole("heading", { name: "Specify" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Write" })).toBeDefined();
    rerender(<RunGraph nodes={nodes} phases={phases} selectedPhase="write" onSelect={() => {}} />);
    expect(screen.queryByText("brief")).toBeNull();
    expect(screen.getByText("draft")).toBeDefined();
  });
});
