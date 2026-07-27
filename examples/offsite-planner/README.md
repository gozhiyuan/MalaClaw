# Research-to-decision assistant

Plan a team offsite in five stages. No programming knowledge required, and
nothing here is about code — it is about **web-enabled agents doing research
that somebody then has to trust.**

```text
scope  ──▶  discover  ──▶  verify × N  ──▶  rank  ──▶  prepare
script      Claude        Codex           script      Claude + human

freeze      search        independently   enforce     draft plan
constraints venues        check claims    the rules   and messages
```

## Why this needs a workflow at all

A capable agent could research and plan an offsite in one session. MalaClaw is
not claiming otherwise. The difference is that a single session would be
simultaneously responsible for remembering the original constraints,
researching options, judging whether its own research is correct, ranking its
own findings, retrying its own failures, tracking what it already covered, and
sending the messages at the end.

That is one actor grading its own homework at every step.

> Claude discovers. Codex challenges. Scripts enforce. Humans authorize.
> MalaClaw remembers.

## Fixture mode — run it with nothing set up

The example ships eight local HTML pages standing in for hotel, restaurant,
activity, and transport listings. No accounts, no MCP servers, no paid APIs, no
network, no email.

```bash
cd examples/offsite-planner
malaclaw validate
malaclaw flow run --simulate
malaclaw flow respond approve-prepare-001 --outcome approve --choice approve
malaclaw flow continue --simulate
```

The two `script` stages really execute; only the agent stages are simulated. So
the rehearsal produces a genuine shortlist, computed by real arithmetic over
real verification records:

```text
✓ garden-table        score 86  $  696
✓ headlands-hike      score 78  $  540
✓ downtown-shuttle    score 60  $  640
✓ harbor-view-hotel   score 51  $3,780  unverified: ['Rooms available on the requested dates']

✗ mission-loft-hotel  verification contradicted: Private meeting room included
✗ grand-central-hotel projected total $7,110 exceeds the hotel budget of $4,400
✗ pier-grill          verification contradicted: Extensive vegetarian menu
✗ bay-sail            projected total $1,850 exceeds the activity budget of $960
```

Read that output again — it is the whole argument for the workflow:

- Two candidates were **caught overselling**. The researcher claimed a private
  meeting room and an extensive vegetarian menu; the fact-checker opened the
  same pages and found a co-working lounge and *limited* vegetarian options.
- Two were **rejected on arithmetic** nobody can argue with.
- One is recommended **with an open question attached**, because the source
  never published availability. It was not quietly resolved into confidence.

## Live mode

Swap the fixtures for real research by enabling web tools for the `discover`
and `verify` stages. MalaClaw does not implement search, calendars, mail, or a
browser — those belong to the worker runtime. The workflow only declares that a
stage is *allowed* to use them, via `allowed_tools`.

The `prepare` stage still only writes drafts. Wiring an MCP mail connector to
actually send them is a change to that stage's tools — and the approval gate in
front of it is why that is a safe thing to do later.

## What each stage is for

**`scope` — script.** Parses `request.yaml` and writes
`reports/constraints.json`: dates, headcount, a per-person figure, and a hard
budget ceiling per category. It runs before any model reads the request, so no
later stage can move the budget or drop a requirement to make its pick work.

**`discover` — Claude Code.** Open-ended search, the one thing a tool-using
agent is genuinely better at than any script. Writes structured candidates
where **every claim carries the source it came from.**

**`verify` — Codex, foreach.** A different worker checks the first one's
homework, one candidate at a time. Each claim comes back `supported`,
`unknown`, or `contradicted`. Unsupported claims are marked unknown, never
rewritten into confident statements. One malformed answer retries alone; an
interrupted run resumes at candidate seven rather than restarting.

**`rank` — script.** Where the workflow stops being persuadable. Hard ceilings,
then a score. A candidate with a contradicted claim is out; a candidate nobody
verified is out; a category with no published ceiling **fails closed** rather
than silently inheriting the whole budget.

**`prepare` — Claude Code + human.** Drafts the plan and the messages, carries
every unresolved question forward, and stops.

## Files

```text
request.yaml               the ask, in plain YAML
fixtures/*.html            eight local listings — no network needed
scripts/
  freeze_constraints.py    stage 1 — the frozen contract
  rank_shortlist.py        stage 4 — the unarguable part
schemas/                   artifact contracts enforced by the engine
.malaclaw/fixtures/        stand-in agent output, for --simulate
```

## Other workflows with this shape

The same five-stage skeleton — *gather → structure → independently check →
enforce policy → draft for approval* — covers a lot of non-coding work:

| Workflow | Shape |
| --- | --- |
| Market opportunity research | collect → extract pain points → cluster → challenge → approve brief |
| Morning operator brief | gather → resolve conflicts → prioritize → draft actions → approve |
| Personal CRM | ingest interactions → identify contacts → enrich → prioritize follow-ups → approve drafts |
| Content campaign | research → outline → produce → fact/brand review → publish approval |
| Event coordination | import guests → contact → parse responses → reconcile exceptions → approve reminders |
| Customer feedback ops | gather → categorize → investigate → create actions → approve updates |
| Job-search assistant | collect roles → rank → tailor materials → independent review → approve applications |
