# Workflow gallery

Sixty-eight workflows that fit MalaClaw, organised by domain.

MalaClaw is a control plane for **tool-using agents**, not a coding orchestrator. Claude Code, Codex, and
OpenClaw-style assistants already reach files, shells, web search, browsers, skills, and MCP servers. MalaClaw owns
what those workers cannot own for themselves: the persistent stages, the declared outputs, the retries, the
validation, and the approvals around them.

## The shape almost all of them share

```text
collect evidence
      ↓
an agent interprets it
      ↓
another worker challenges or enriches it
      ↓
a script or policy validates it
      ↓
a human authorises the consequential action
```

> **One agent finds. Another agent reasons. A script checks. A human decides. MalaClaw remembers.**

The middle three steps are what a single agent session cannot do honestly, because the same actor would be
producing the evidence, judging it, and deciding what to do about it.

## Status

Two of these ship as runnable examples. **The other sixty-six are patterns** — worked-out designs, not
implementations. They are catalogued here because the five-stage shape transfers almost mechanically, and because
deciding which to build next should be an informed choice.

| | Meaning |
| --- | --- |
| **Shipped** | A runnable example in this repository, exercised by CI |
| *(unmarked)* | A design sketch. Nothing is implemented |

## Six strongest candidates

If you are picking what to build next, these generalise furthest:

| # | Pattern | Flow | Why it earns its place |
| --- | --- | --- | --- |
| 1 | **Research-to-decision pipeline** | discover → extract → verify → score → approve | Reusable for products, vendors, locations, investments, grants, and purchases |
| 2 | **Case-management queue** | intake → investigate → propose → validate → approve | Works for tickets, claims, invoices, applications, compliance issues, maintenance |
| 3 | **Content production factory** | research → draft → fact-check → package → approve | Easy to understand, and naturally uses different agent strengths |
| 4 | **Event / offsite planner** | scope → discover → verify → optimise → approve | The most visually compelling non-technical quick start |
| 5 | **Personal CRM follow-up engine** | ingest → extract commitments → enrich → draft → approve | Shows MCP, mail, and calendar skills without MalaClaw implementing any of them |
| 6 | **Market opportunity validator** | collect complaints → cluster → verify → rank → approve experiment | A market-research factory with explicit contracts and evidence boundaries |

## Research and decision-making

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| Product idea validator | collect complaints → cluster pain points → verify demand → score opportunities → approve concept | Prevents one agent from finding evidence and judging its own evidence |
| Competitive intelligence report | discover competitors → extract claims → verify sources → compare features/pricing → approve report | Persistent source ledger and a repeatable comparison |
| Vendor selection | gather proposals → normalise terms → investigate vendors → score against policy → approve shortlist | Deterministic scoring plus human purchasing authority |
| Software/tool evaluation | define requirements → research tools → run trials → score results → approve recommendation | Combines web research with scripted benchmarks |
| Location selection | gather cities/sites → research costs → verify constraints → rank options → approve visit list | Offices, restaurants, warehouses, or events |
| Investment research memo | gather filings/news → extract thesis → challenge assumptions → run valuation scenarios → approve memo | Separates bullish analysis, sceptical review, and numerical checks |
| Policy research brief | collect primary sources → summarise positions → verify citations → compare impacts → approve brief | Durable provenance and adversarial review |
| Academic literature review | search papers → screen relevance → extract findings → synthesise evidence → approve review | A natural `foreach` across papers, and resumable |
| Grant opportunity matching | discover grants → extract eligibility → match projects → draft applications → approve submissions | Deadlines, eligibility validators, and approval gates |
| Due diligence investigation | collect documents → identify risks → verify red flags → create risk matrix → approve next action | Long-running evidence gathering with explicit blockers |

## Personal-assistant workflows

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| **Team offsite planner** — **Shipped** ([`examples/offsite-planner`](../examples/offsite-planner)) | scope → discover → verify × N → rank → prepare | Agents research; scripts enforce budget ceilings; a human approves before anything is sent |
| Trip planner | freeze preferences → research options → verify logistics → optimise itinerary → approve bookings | Agents research; scripts enforce time and budget constraints |
| Home buying assistant | collect listings → enrich neighbourhood data → inspect disclosures → rank properties → approve tours | Persistent property-by-property state |
| Apartment rental search | gather listings → filter constraints → detect scams → compare total costs → approve contacts | Bounded outreach and duplicate detection |
| Personal CRM follow-up | ingest interactions → extract commitments → enrich contacts → prioritise follow-ups → approve messages | Prevents forgotten commitments and unsafe auto-sending |
| Inbox action queue | classify mail → extract obligations → research context → draft responses → approve changes | The human stays the final authority for mail and calendar actions |
| Family schedule coordinator | gather calendars → detect conflicts → propose resolutions → draft messages → approve updates | Durable conflict handling across people and services |
| Major purchase advisor | gather requirements → research products → verify reviews/specs → score choices → approve purchase plan | Avoids recommendation drift and unsupported claims |
| Relocation planner | research locations → estimate costs → compare schools/commutes → build timeline → approve tasks | Long-running, multi-source, with evolving state |
| Event guest coordination | import guests → send inquiries → parse replies → resolve exceptions → approve final plan | Each guest becomes a resumable workflow unit |

## Business operations

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| Customer feedback pipeline | collect feedback → classify themes → investigate causes → propose actions → approve roadmap updates | Every recommendation traces back to source feedback |
| Sales account research | gather company data → identify triggers → map stakeholders → draft outreach → approve send | Persistent account dossiers and controlled external actions |
| RFP response factory | ingest RFP → extract requirements → draft sections → compliance check → approve submission | Parallel section generation with deterministic completeness checks |
| Contract review intake | parse agreement → identify clauses → compare playbook → draft redlines → approve legal escalation | Policies and human gates stay outside the model |
| Invoice exception resolution | ingest invoices → detect anomalies → investigate evidence → propose resolution → approve payment action | Scripts own the arithmetic; agents own the investigation |
| Procurement request workflow | collect request → find suppliers → compare quotes → run policy checks → approve order | A hard authority boundary before spending |
| Support escalation manager | gather ticket history → diagnose → propose response/fix → verify resolution → approve customer update | Durable handoffs between research, engineering, and communication |
| Incident postmortem | collect logs/timeline → identify hypotheses → test hypotheses → draft findings → approve actions | Prevents narrative generation before the evidence is complete |
| Weekly executive review | gather metrics → detect anomalies → investigate drivers → write narrative → approve distribution | Scripts supply the metrics; agents explain them |
| Hiring pipeline assistant | parse applicants → score against rubric → research evidence → produce interview briefs → approve advancement | Evaluation criteria are frozen up front and auditable afterwards |

## Content and media production

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| YouTube production pipeline | research topic → write script → fact-check → create asset plan → approve publishing package | Separate editorial and factual roles |
| Podcast production | research guest → prepare questions → process transcript → create clips/show notes → approve publication | Work spans before and after recording |
| Newsletter factory | discover stories → verify sources → draft issue → editorial review → approve send | Stops unsupported claims reaching publication |
| Social campaign builder | research audience → design campaign → generate variants → brand/compliance review → approve schedule | A natural `foreach` across platforms and posts |
| Course creation | research curriculum → outline lessons → produce material → assess quality → approve release | Long-running, with chapter-by-chapter checkpoints |
| Book production | research → outline → draft chapters → continuity/fact review → approve manuscript | Like MrMaLiang, but broadly understandable |
| Localisation pipeline | extract source content → translate → terminology review → visual/layout QA → approve release | Different models can specialise by language or task |
| Brand refresh | audit brand → research market → generate directions → test consistency → approve identity | Mixes text, screenshots, image inspection, and human review |
| SEO content update | audit pages → research changes → rewrite → validate claims/links → approve deployment | Scales across dozens or hundreds of pages |
| Video clipping workflow | transcribe → identify highlights → generate cuts → quality review → approve publishing | Each clip is an independent resumable unit |

## Engineering and technical operations

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| **Bug-fix queue** — **Shipped** ([`examples/bug-fix-queue`](../examples/bug-fix-queue)) | inspect → plan → repair × N → verify × N → approve release | The self-contained coding demo: evidence first, one bounded unit per issue, script-certified |
| Security vulnerability response | scan → prioritise → patch → verify → approve deployment | Strong policy and risk boundaries |
| Cloud cost optimisation | collect usage → identify waste → propose changes → simulate savings → approve execution | Agents never delete infrastructure without approval |
| Database migration | inventory → design migration → execute batches → validate data → approve cutover | Real resumability across long-running batches |
| Data-quality repair campaign | profile data → classify defects → generate repair plans → apply/validate → approve publication | A natural mix of model judgment and deterministic checks |
| Production incident remediation | collect evidence → diagnose → propose fix → run controlled verification → approve rollout | Persistent state matters when incidents span shifts |
| API integration rollout | inspect provider docs → design adapter → implement → run contract tests → approve release | Different workers can research and implement |
| Repository modernisation campaign | inventory repos → plan changes → update × N → test × N → approve merges | Built for fleet scale, not a single repo |
| Accessibility remediation | scan pages → inspect failures → implement fixes → visual/test verification → approve deployment | Can use image inputs and browser tooling |
| Documentation drift repair | compare docs/code → identify stale claims → rewrite → validate examples → approve publication | Agents research; scripts actually run the documented commands |

## Operations involving the physical world

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| Construction quote comparison | ingest quotes → normalise scope → identify omissions → compare totals → approve contractor shortlist | Handles inconsistent documents under hard budget rules |
| Maintenance coordinator | receive issue → diagnose → research providers → prepare work order → approve booking | External action stays behind a gate |
| Inventory replenishment | gather stock → forecast needs → research suppliers → create order plan → approve purchase | Deterministic quantity checks plus agent research |
| Restaurant / event sourcing | gather requirements → find candidates → verify availability → rank → approve inquiries | Easy to demonstrate with fixture web pages |
| Shipping exception resolution | gather tracking → diagnose exception → research options → propose resolution → approve refund/reship | Each shipment carries independent state |
| Insurance claim organiser | collect evidence → classify documents → identify missing items → draft claim package → approve submission | Strong document lineage and completeness checks |
| Medical appointment preparation | gather records → organise history → identify questions → create visit brief → approve final summary | **Organisation, not diagnosis** — position it that way, and keep the human gate |
| Vehicle maintenance planner | gather records → identify upcoming service → research pricing → prioritise work → approve appointments | Durable multi-month maintenance state |
| Home renovation planner | define goals → research options → compare quotes/materials → build schedule → approve spending | A long-running project with repeated approvals |
| Wedding planning assistant | gather constraints → research vendors → compare packages → coordinate timeline → approve communications | Many providers and evolving state make orchestration worth it |

## Monitoring and recurring operations

These pair with an external scheduler. Point cron, a `--loop` wrapper, or a CI job at `malaclaw flow continue`:
the scheduler decides *when* to poke, and MalaClaw already knows *what is left to do*.

| Use case | Five-stage flow | Why MalaClaw helps |
| --- | --- | --- |
| Regulatory change monitor | discover updates → classify relevance → investigate impact → draft actions → approve distribution | Each update becomes an auditable case |
| Competitor launch monitor | collect changes → verify claims → compare positioning → assess impact → approve alert | Avoids noisy one-shot alerts |
| Price and availability watch | collect options → detect meaningful change → verify conditions → recommend action → approve purchase | Durable state prevents repeated alerts |
| Reputation monitoring | collect mentions → classify risk → investigate context → draft response → approve publication | A human gate protects public communications |
| Security advisory monitor | collect advisories → match inventory → assess exposure → propose remediation → approve work | Durable mapping from advisory to affected systems |
| Research surveillance | collect new papers → filter relevance → extract findings → compare with current beliefs → approve digest | Better than a stateless recurring summary |
| Grant / deadline tracker | collect opportunities → verify eligibility → prioritise → prepare next actions → approve applications | A workflow that runs across months |
| Renewal management | identify upcoming renewals → research alternatives → calculate impact → prepare negotiation → approve decision | SaaS, insurance, leases, and contracts |

## Adapting one of these

Start from whichever shipped example is structurally closer — [`bug-fix-queue`](../examples/bug-fix-queue) for a
queue of independent cases, [`offsite-planner`](../examples/offsite-planner) for research-to-decision — and change
the domain, not the skeleton.

Three things decide whether the result is worth the YAML:

1. **The verification step has to be real.** If stage 4 is another model agreeing with stage 2, you have built a
   more expensive single agent. It should be a script, a policy check, or at minimum a *different* worker with
   access to the original sources.
2. **A negative result has to be representable.** "This vendor does not qualify", "this patch does not fix the
   bug", "this claim is unsupported" — these are verdicts, not failures. Write them as data, or one bad item will
   stop the whole run.
3. **The consequential action has to be behind a gate.** Sending mail, spending money, merging code, deleting
   infrastructure. If nothing in the workflow is consequential, you probably do not need a workflow.

See [`design-workflow`](../skills/design-workflow/SKILL.md) to have a coding agent draft one for you, and
[`docs/how-it-works.md`](how-it-works.md) for the mechanics.
