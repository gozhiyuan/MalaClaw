# Operator acceptance journeys (UI-0.3)

The redesign is accepted when an operator can complete each journey below
without reading raw files or knowing a workspace path in advance.

Each journey states the **trigger**, the **path**, and the **acceptance test** —
written so it can become a Playwright spec (§20) rather than a vague goal.

---

## 1. Find a blocked run and resolve it

**Trigger.** A flagship run stopped overnight; the operator does not know which
project or why.

**Path.** Overview → alert feed shows the blocker with severity, first/last
occurrence and remediation → open run → unit inspector shows the failing unit's
outcome and findings → act (retry / resume / adjust limit).

**Acceptance.**
- The blocked run is visible from the landing page with **no path typed**.
- The alert states *what to do*, not only what happened.
- A provider quota blocker is distinguishable from a validation failure.
- Every action offered maps to a documented CLI command (UI-2.5).

---

## 2. Review and respond to an approval

**Trigger.** A run is paused at a human approval gate.

**Path.** Review inbox → card shows question, related artifacts, validation
findings and waiting time → preview the artifact inline → approve / reject /
request revision with feedback.

**Acceptance.**
- Pending approvals across **all** projects appear in one inbox.
- The artifact under review is previewable without downloading it.
- The response is recorded as an immutable workspace artifact and injected into
  the next attempt (requires MC-5; until then approve-only remains valid).
- Rejecting requires a reason.

---

## 3. Diagnose a failed unit

**Trigger.** A unit failed validation three attempts running.

**Path.** Run detail → timeline shows the retry segments → select the unit →
Validation tab lists structured findings → Prompt and Logs tabs on demand.

**Acceptance.**
- Findings are shown as **structured items** (code, severity, artifact), not a
  blob of text — MC-4 makes this available.
- A non-retryable finding (broken `schema_ref`, unknown validator) is visually
  distinct from an artifact-quality failure, because the remedy differs.
- Prompt and log content is lazy-loaded and collapsed by default (§18.4).
- Nothing exposes hidden model reasoning (§18.5).

---

## 4. Compare two attempts

**Trigger.** Attempt 2 looks worse than attempt 1.

**Path.** Unit inspector → Attempts → compare → side-by-side artifact diff with
a header showing runtime, model, prompt hash, duration, tokens and validation
result for each.

**Acceptance.**
- The comparison header makes the *cause* of the difference legible (different
  model? different inputs?), not just the textual diff.
- Comparing a Codex attempt against a Claude attempt works.
- Large artifacts are diffed without freezing the tab.

---

## 5. Cancel a remote experiment

**Trigger.** A GPU job is burning budget on a candidate already known bad.

**Path.** Experiments → compute view → select the run → cancel → confirm.

**Acceptance.**
- Cancellation reaches the **durable remote handle**, not just the local
  scheduler, and works even when no scheduler process is alive.
- The confirmation states what will be lost and what is retained.
- Partial results are preserved and the node is recorded in lineage rather than
  vanishing.
- No provider credentials are ever displayed.

---

## 6. Inspect manuscript release readiness

**Trigger.** "Is the paper ready to submit?"

**Path.** Project → Release → gate checklist (corpus gates, citation
verification, evidence audit, claim support, figures/LaTeX, visual QA, page and
word targets, experiment verification, submission package).

**Acceptance.**
- Every failed gate links to the evidence that failed it and to a remediation.
- A passing checklist corresponds exactly to what `final_validate` enforces —
  the UI never invents or relaxes a gate (MM-5.3).
- Advisory warnings are visually distinct from blocking failures.

---

## 7. Find the experiment that produced a paper claim

**Trigger.** A reviewer asks where a number in the manuscript came from.

**Path.** Manuscript → claim → evidence locator → experiment manifest →
lineage node → trial records and audit.

**Acceptance.**
- The chain from rendered claim to audited trial is navigable **in both
  directions**.
- Every hop shows a checksum or commit, so provenance is verifiable rather than
  asserted.
- A claim backed only by a proxy or reduced-scale study is labeled as such
  (LE §16.5).

---

## Cross-cutting acceptance

Applies to every journey:

| Requirement | Source |
| --- | --- |
| Reachable by keyboard alone; visible focus ring | §7.4 |
| Status conveyed by text, never colour alone | §7.2 |
| Loading, empty and error states exist for every view | §20 |
| Live state change visible in under 1s | §19 |
| Destructive actions state what repeats and what it costs | §11.5 |
| Every mutation is audited (user, time, target, params, outcome) | §18.6 |
| Nothing requires typing an absolute filesystem path | §9.1 |
| Works with no MrMaLiang extension installed | §21 |
