# The Arsenale spec, version 0.1

Arsenale is a workspace where people propose work, agents do it, and people (or their own
delegate agents) review what the agents produce. This document defines the building blocks and
the rules between them, so that any server, client or agent can work with any other.

The machine-readable contract lives next to this file:

| File | What it is |
|---|---|
| [`spec/schemas/*.schema.json`](../spec/schemas) | JSON Schema (draft 2020-12) for every record and request body |
| [`packages/spec`](../packages/spec) | The same models as Zod schemas, plus the review rules as pure functions (TypeScript) |
| [`packages/server`](../packages/server) | The reference implementation: an MCP server with storage, review routing and delegates |

The Zod schemas are the source of truth. The JSON Schemas are generated from them, and a test
fails if the committed copies fall out of date.

## Building blocks

```
Persona ──default templates──▶ DelegateTemplate
   ▲                                │ copied into
   │ roles                          ▼
Person ──has one of each kind──▶ PersonDelegate (decision, prioritization) ──▶ DelegateVersion, DelegateRun
   │
   │ proposes                Agent ──claims──┐
   ▼                                         ▼
Proposal ─────────────────────────────▶ Artifact ──▶ Review
                                             │
                     ReviewPolicy ──rules────┘──▶ QueueItem (per person)
```

| Block | What it is |
|---|---|
| **Persona** | A role: name, description, responsibilities, who it escalates to, and its default delegate templates. Built-in personas ship with Arsenale; teams edit them or create their own, optionally as a copy (`basedOn`). Personas are archived, never deleted. |
| **Person** | A human. Holds one or more roles, each naming a persona, optionally with extra personal responsibilities and a list of systems the role is limited to. |
| **DelegateTemplate** | A reusable starting point for a delegate: instructions (markdown) and limits, of one kind. |
| **PersonDelegate** | One of a person's own agents. Every person has exactly one of each kind: **decision** and **prioritization**. Both start off, and only that person can change them. |
| **DelegateVersion** | An immutable snapshot of a delegate at one version (instructions, limits, on/off and a SHA-256), so any delegate action can be traced to the exact rules behind it. |
| **DelegateRun** | The record of one delegate run: approve, reject, defer, skipped, ranked or error, with its rationale. |
| **Agent** | Software that does the work. It claims proposals and submits artifacts, or reviews artifacts automatically (tests, a reviewer agent). |
| **Proposal** | Anything someone wants done. Built-in kinds are `research` ("can you research what this is about?"), `improvement` and `new_project`; custom kinds are allowed. People and agents can both propose (an agent that spots an operational problem proposes a fix). |
| **Artifact** | The output of work on a proposal: a report, plan, design, code change, release or note (custom kinds allowed). Content is inline markdown, text or JSON, or a link (a pull request, a document). Artifacts are what get reviewed. |
| **ReviewPolicy** | Which reviewers an artifact needs, how their verdicts combine, the deadline, and what happens when it passes. |
| **Review** | One verdict on an artifact, by a person, a person's decision delegate, or an agent. Rejections must carry a comment. |
| **QueueItem** | A person's to-do: an artifact waiting on them, with the priority their prioritization delegate gave it. |
| **Event** | An append-only log entry for every change. |

### Records

Every stored record has `id`, `createdAt`, `updatedAt` and `rev`. Timestamps are ISO 8601 in UTC.
`rev` starts at 1 and increases on every write. An update must send the `rev` it read, and a stale
`rev` is a conflict; read the record again and retry. Ids are opaque, time-sortable
strings with a type prefix (`prp_…`, `art_…`). The exceptions are personas and review policies,
whose ids are readable slugs (`software-engineer`).

### Actors

Every action is taken by an **Actor**:

- `{ type: "person", id }`: a human.
- `{ type: "delegate", id, personId, kind, version }`: a person's delegate, acting for that person under a specific version of its instructions.
- `{ type: "agent", id }`: an agent.
- `{ type: "system" }`: the server itself, for example when a deadline passes or when it loads the defaults.

Arsenale has no login. Each call says which person or agent it acts as, and the server checks
that the actor exists and is active. Agents cannot change workspace setup (personas, templates,
people, agents, policies), and only a person can change their own delegates or pin a priority.
Put Arsenale behind your own access control if callers should not be able to act as one another.

## Lifecycles

### Proposal

```
draft ──submit──▶ open ──claim / first artifact──▶ in_progress ──complete──▶ completed
  └───────────────┴──────────────withdraw (proposer)───────────┴──▶ withdrawn
```

- A proposal created with `submit: false` stays a draft; agents only see open proposals.
- An agent claims an open proposal. It can only claim kinds it `handles` (an empty list means any kind). Submitting the first artifact claims the proposal automatically.
- Only the claiming agent or the proposer may submit artifacts.
- The claiming agent or the proposer completes the proposal. It cannot be completed while any of its artifacts is still in review.
- Withdrawing a proposal withdraws its artifacts that are in review, and cancels their queue items.

### Artifact

```
in_review ──▶ approved     (reviews, policy, or timeout)
in_review ──▶ rejected     (reviews or timeout); the producer may submit a new revision that supersedes it
in_review ──▶ withdrawn    (producer, or the proposal was withdrawn)
in_review | rejected ──▶ superseded   (a new revision was submitted)
```

An artifact ends in exactly one **resolution**, which records how it was decided:

| `resolution.via` | Meaning |
|---|---|
| `policy` | The matching policy needs no review (`review: none`), so it was approved on submission |
| `delegate` | A person's decision delegate approved or rejected it |
| `human` | A person approved or rejected it |
| `agent` | An automated reviewer approved or rejected it |
| `timeout` | The deadline passed and the policy's `onTimeout` decided |

Rejections carry the reviewers' comments, so the producing agent knows what to change.

## Review rules

When an artifact is submitted, the server picks the **most specific matching policy** and copies
its rules onto the artifact (`artifact.review`). Later policy edits never change an open review.

**Matching.** A policy's `match` may name `artifactKind`, `proposalKind` and `risk`. Every named
key must equal the artifact's. Specificity is the sum of the matched keys' weights: artifact kind
4, proposal kind 2, risk 1. So a rule on artifact kind always beats a rule on proposal kind.
Policies with the same keys tie, and the lower id wins. A policy with an empty `match` is the
fallback. A workspace should always have one.

**Reviewer groups.** Each entry in `reviewers` is a group, and every verdict counts toward one
group:

- `{ type: "persona", id }`: anyone holding that persona. If the person's role is limited to some systems, they are only asked when the proposal touches one of them. Key: `persona:<id>`.
- `{ type: "proposer" }`: the person who made the proposal. Typical for research. Key: `proposer`.
- `{ type: "agent", id }`: an automated reviewer. Key: `agent:<id>`.

**Counting.** Only the latest verdict of each reviewer counts. A delegate's verdict is its
person's verdict, so a person can overrule their own delegate, and the two never count twice.

| Mode | Approved when | Rejected when |
|---|---|---|
| `single` | the first verdict is an approval | the first verdict is a rejection |
| `any` | any group approves | with `veto: true`, any rejection. Without veto, rejections are recorded but only an approval or the deadline decides. |
| `all` | every group has an approval | any rejection |
| `quorum` | `quorum` approvals | `quorum` rejections |
| `sequential` | each group approves, in order | any rejection in the current stage |

In `sequential` mode, only the current stage is asked. In `all` mode, groups that have already
approved are not asked again.

**Deadlines.** `dueAt` is the submission time plus `slaHours`. When it passes, `onTimeout` decides:

- `approve` or `reject`: the artifact is resolved with `via: timeout`.
- `escalate`: the review moves to the personas that the reviewer personas escalate to. Anyone holding one of them can then decide alone (key `escalation:<persona>`).
- `none`: nothing happens, apart from a single `review.overdue` event.

## Delegates

Every person has two delegates. Both start **off**. Both follow only the instructions the person
wrote (which start from their persona's template), and both are limited by hard rules checked in
code, which the model cannot override.

### Decision delegate

It reviews artifacts on the person's behalf. When an artifact starts waiting on a person whose
decision delegate is on, the person's queue item starts as `delegate_pending` and the delegate
runs:

1. **Checks before asking the model.** The delegate must be on and have instructions. The artifact kind must be among the `artifactKinds` it allows (if that is set), and the artifact's risk must be at or below `maxRisk` (default `low`). If any check fails, the item goes to the person (`awaiting_human`) and the reason is recorded.
2. **The model's judgement.** The model reads the person's roles and instructions, the proposal and the artifact, and answers approve, reject or defer, with a confidence and a rationale.
3. **Checks on the answer.** A confidence below `minConfidence` (default 0.8) becomes defer. A reject becomes defer unless `mayReject` is on (default off), and a reject without a rationale also becomes defer.
4. **Outcome.** An approve or reject is recorded as a review by the delegate actor, with the instructions version it used. A defer leaves the item with the person, along with the delegate's reason.

When the person changes their decision delegate while it is on, it tries again on what is still
waiting on them.

### Prioritization delegate

It decides the order the person sees their work in. It never reviews anything.

- With `rankQueue` (default on), it gives every item waiting on the person a level: p0 (now), p1 (today), p2 (normal) or p3 (whenever), plus an order and a one-line reason. The queue is sorted by level, then that order, then deadline. With the delegate off, the queue is sorted by deadline alone.
- With `setProposalPriority` (default off), it also sets the priority of open proposals the person made.
- A priority a person sets on a proposal is **pinned**, and delegates never change it. Setting the level to `null` removes the pin.
- It runs when the person's queue or proposals change. It skips the model call when its inputs are unchanged. Ids the model returns that it was not given are ignored.

### Who runs a delegate

A delegate's prompt can be answered by a model the server calls itself, or by any client's
model: the client fetches the prompt (the `get_delegate_task` tool or the delegate prompts) and
sends the answer back (`submit_delegate_answer`) with the delegate version it used. Either way
the answer goes through the same checks, so a client cannot do more than the person allowed. An
answer produced under an older version is refused. A server with no model leaves eligible items
`delegate_pending` until a client answers; the person can still review them at any time.

### Versions

Each change to a delegate (instructions, limits, on/off, template, provider) is a new version and
is saved as a `DelegateVersion`. Every delegate review, ranking and deferral records the version
it ran under, and is logged as a `DelegateRun`.

## MCP interface

The reference server speaks the [Model Context Protocol](https://modelcontextprotocol.io), over
stdio or Streamable HTTP. Tool arguments are the request bodies in `spec/schemas`, plus:

- `as`: who the call acts as, `person:<id>` or `agent:<id>`. When it is left out, the server's default actor (`ARSENALE_ACTOR`) is used. Setup tools left without an actor act as the system.
- An id, for tools that act on one record.

| Area | Tools |
|---|---|
| Personas | `list_personas`, `get_persona`, `create_persona`, `update_persona` |
| Delegate templates | `list_delegate_templates`, `get_delegate_template`, `create_delegate_template`, `update_delegate_template` |
| People and agents | `list_people`, `get_person`, `add_person`, `update_person`, `list_agents`, `register_agent`, `update_agent` |
| Review policies | `list_review_policies`, `create_review_policy`, `update_review_policy` |
| Person delegates | `get_delegates`, `update_delegate`, `list_delegate_history`, `get_delegate_task`, `submit_delegate_answer` |
| Proposals | `propose`, `list_proposals`, `get_proposal`, `update_proposal`, `submit_proposal`, `withdraw_proposal`, `claim_proposal`, `complete_proposal`, `set_proposal_priority` |
| Artifacts and reviews | `submit_artifact`, `list_artifacts`, `get_artifact`, `withdraw_artifact`, `review_artifact`, `get_queue` |
| Events | `list_events` (poll with `after`, the last `seq` seen) |

Prompts: `decision-delegate` (argument `queueItemId`) and `prioritization-delegate` (argument
`personId`) give a client's model the delegate's full prompt.

Results are JSON in both the text content and `structuredContent`; lists come back as `{ items }`.
Errors are tool errors whose text starts with a code: `invalid`, `forbidden`, `not_found` or
`conflict`.

**How an agent works with Arsenale.**

1. List open proposals (`list_proposals` with `status: "open"`).
2. Claim one.
3. Do the work.
4. Submit artifacts.
5. Poll `list_events` for `artifact.approved` and `artifact.rejected` on its artifacts. A rejection's comments say what to change; submit a revision with `supersedes`.
6. Complete the proposal when the work is done.

**How a person works with Arsenale.** Propose work with `propose`, take `get_queue` in order,
and approve or reject with `review_artifact`. Turn delegates on and shape them with
`update_delegate`.

## LLM providers

Delegates call a model through one interface: a structured call whose reply is validated against
a schema. The reference server includes an Anthropic (Claude) provider. With none configured,
the server calls no model and clients run delegates. A person can choose a provider and model for
each delegate. A server can register any provider that implements the interface.

## Not in 0.1

- Authentication. Callers say who they act as; any person can edit personas, policies and agents.
- Multiple workspaces (tenancy).
- Push notifications for events. Poll `list_events` instead.
- Systems (codebases, services) as first-class records. Today proposals and roles name them as free-form strings.
- A Postgres storage adapter. The storage interface is ready for one.

The spec is versioned. Until 1.0, a minor version may change the contract.
