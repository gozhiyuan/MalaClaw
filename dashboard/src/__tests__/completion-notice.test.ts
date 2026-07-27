import { beforeEach, describe, expect, it } from "vitest";
import { pendingCompletionNotices, resetCompletionNotices } from "../lib/completion-notice";

beforeEach(resetCompletionNotices);

describe("completion wake-up", () => {
  const run = (status: string) => [{ id: "study-a", projectName: "Study A", status }];

  it("does not announce a run that was already finished when first seen", () => {
    // Opening a tab on a week-old completed run must not fire a notification.
    expect(pendingCompletionNotices(run("completed"))).toEqual([]);
  });

  it("announces a transition into a terminal status exactly once", () => {
    expect(pendingCompletionNotices(run("running"))).toEqual([]);
    expect(pendingCompletionNotices(run("completed"))).toHaveLength(1);
    // A reconnect that replays the same status must stay silent.
    expect(pendingCompletionNotices(run("completed"))).toEqual([]);
  });

  it("ignores non-terminal transitions", () => {
    pendingCompletionNotices(run("running"));
    expect(pendingCompletionNotices(run("paused_by_operator"))).toEqual([]);
  });

  it("announces failure and cancellation, not just success", () => {
    pendingCompletionNotices(run("running"));
    expect(pendingCompletionNotices(run("failed"))).toHaveLength(1);

    resetCompletionNotices();
    pendingCompletionNotices(run("running"));
    expect(pendingCompletionNotices(run("cancelled"))).toHaveLength(1);
  });

  it("tracks runs independently", () => {
    pendingCompletionNotices([{ id: "a", projectName: "A", status: "running" }, { id: "b", projectName: "B", status: "running" }]);
    const fresh = pendingCompletionNotices([{ id: "a", projectName: "A", status: "completed" }, { id: "b", projectName: "B", status: "running" }]);
    expect(fresh.map((entry) => entry.id)).toEqual(["a"]);
  });
});
