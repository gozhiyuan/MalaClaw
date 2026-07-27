import { useState } from "react";
import type { DashboardReview } from "../hooks/useApi";
import { useReviews, useRespondToReview, useApproveBudget } from "../hooks/useApi";

type Outcome = "approve" | "revise" | "reject";

function parseStructuredResponse(value: string): Record<string, unknown> | undefined {
  if (!value.trim()) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("Structured response must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function ReviewInbox() {
  const reviews = useReviews();
  const respond = useRespondToReview();
  const approveBudget = useApproveBudget();
  const [filter, setFilter] = useState<"all" | "human" | "budget">("all");
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [structured, setStructured] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const submitResponse = (item: DashboardReview, outcome: Outcome) => {
    try {
      const choice = choices[item.id];
      if (item.choices?.length && outcome !== "reject" && !choice) {
        throw new Error("Choose an answer before submitting this response.");
      }
      const body = {
        version: 1,
        outcome,
        ...(feedback[item.id]?.trim() ? { feedback: feedback[item.id].trim() } : {}),
        ...(choice ? { choice } : {}),
        ...(item.responseSchemaRef ? { structured: parseStructuredResponse(structured[item.id] ?? "") } : {}),
      };
      if (outcome === "revise" && !body.feedback) throw new Error("Revision requests need feedback.");
      setErrors((current) => ({ ...current, [item.id]: "" }));
      respond.mutate({ id: item.id, runId: item.runId, response: body });
    } catch (error) {
      setErrors((current) => ({ ...current, [item.id]: error instanceof Error ? error.message : String(error) }));
    }
  };

  if (reviews.isLoading) return <p className="page-state">Loading review inbox…</p>;
  if (reviews.isError) return <p className="page-state danger">Could not load reviews: {reviews.error.message}</p>;
  const items = (reviews.data ?? []).filter((item) => filter === "all" || item.kind === filter);

  return <div className="review-inbox">
    <div className="page-intro"><div><h1 className="page-title">Review inbox</h1><p>Responses are stored as immutable workspace artifacts before the flow advances.</p></div>
      <select aria-label="Filter reviews" value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}><option value="all">All review types</option><option value="human">Human feedback</option><option value="budget">Budget approval</option></select>
    </div>
    {items.length === 0 ? <p className="empty-panel">No pending reviews.</p> : <div className="review-list">{items.map((item) => <article className="overview-section review-card" key={item.runId + ":" + item.id}>
      <div><span className={"status-badge " + (item.risk === "spend" ? "status-paused_for_approval" : "status-running")}>{item.kind === "budget" ? "Spend authorization" : "Review"}</span><h2>{item.projectName} · {item.stageId}</h2><p>Waiting since {new Date(item.waitingSince).toLocaleString()}</p></div>
      {item.question && <p className="review-question">{item.question}</p>}
      {item.artifacts.length > 0 && <p>Artifacts: {item.artifacts.map((artifact) => <code key={artifact}>{artifact} </code>)}</p>}
      {item.kind === "budget" ? <button type="button" onClick={() => { if (window.confirm("Authorize the declared budget gate?")) approveBudget.mutate({ id: item.id, runId: item.runId }); }} disabled={approveBudget.isPending}>Authorize budget</button> : <div className="review-response">
        {item.choices?.length ? <label>Required choice<select aria-label={"Choice for " + item.id} value={choices[item.id] ?? ""} onChange={(event) => setChoices((current) => ({ ...current, [item.id]: event.target.value }))}><option value="">Select an answer…</option>{item.choices.map((choice) => <option key={choice} value={choice}>{choice}</option>)}</select></label> : null}
        {item.responseSchemaRef ? <label>Structured response ({item.responseSchemaRef})<textarea aria-label={"Structured response for " + item.id} value={structured[item.id] ?? ""} onChange={(event) => setStructured((current) => ({ ...current, [item.id]: event.target.value }))} placeholder='Required JSON object, e.g. {"decision":"approve"}' /></label> : null}
        <label>Feedback<textarea value={feedback[item.id] ?? ""} onChange={(event) => setFeedback((current) => ({ ...current, [item.id]: event.target.value }))} placeholder="Required for revise; retained in the response artifact." /></label>
        {errors[item.id] ? <p className="field-error" role="alert">{errors[item.id]}</p> : null}
        <div><button type="button" onClick={() => submitResponse(item, "approve")} disabled={respond.isPending}>Approve</button><button type="button" onClick={() => submitResponse(item, "revise")} disabled={respond.isPending}>Request revision</button><button type="button" className="danger-button" onClick={() => submitResponse(item, "reject")} disabled={respond.isPending}>Reject</button></div>
      </div>}
    </article>)}</div>}
  </div>;
}
