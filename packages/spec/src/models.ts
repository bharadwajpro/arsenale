/**
 * The Arsenale data model, version 0.1.
 *
 * These Zod schemas are the source of truth. The JSON Schemas in `spec/schemas/` are generated
 * from them, so any implementation (another server, a client, a UI) can validate against the
 * same contract.
 *
 * Conventions:
 * - Timestamps are ISO 8601 strings in UTC.
 * - Every stored record carries `id`, `createdAt`, `updatedAt` and `rev`. `rev` starts at 1 and
 *   goes up by one on every write; clients send it back to update (optimistic concurrency).
 * - Ids are opaque strings with a type prefix (`per_`, `prp_`, `art_`…), except personas and
 *   review policies, which use readable slugs (`software-engineer`).
 */
import { z } from "zod/v4";

export const SPEC_VERSION = "0.1.0";

/** Named schemas, exported as JSON Schema files. */
export const models = z.registry<{ id: string; description?: string }>();
/** The same named schemas, in declaration order. */
export const namedModels: { id: string; schema: z.ZodType }[] = [];
export const named = <T extends z.ZodType>(id: string, schema: T, description?: string): T => {
  models.add(schema, { id, description });
  namedModels.push({ id, schema });
  return schema;
};

// ── Primitives ──────────────────────────────────────────────────────────────

export const Id = z.string().min(1).max(128);
export const Slug = named("Slug", z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), "Lowercase id with dashes, e.g. `software-engineer`.");
export const Timestamp = z.iso.datetime({ offset: true });
export const Risk = named("Risk", z.enum(["low", "medium", "high"]));
export const PriorityLevel = named("PriorityLevel", z.enum(["p0", "p1", "p2", "p3"]), "p0 now, p1 today, p2 normal (the default), p3 whenever.");
export const Markdown = z.string().max(200_000);

const record = {
  createdAt: Timestamp,
  updatedAt: Timestamp,
  rev: z.int().min(1),
};

export const DelegateKind = named("DelegateKind", z.enum(["decision", "prioritization"]));

/** Who did something. Delegates act for one person and always say which version of their instructions they used. */
export const Actor = named(
  "Actor",
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("person"), id: Id }),
    z.object({ type: z.literal("delegate"), id: Id, personId: Id, kind: DelegateKind, version: z.int().min(1) }),
    z.object({ type: z.literal("agent"), id: Id }),
    z.object({ type: z.literal("system") }),
  ]),
);

// ── Personas ────────────────────────────────────────────────────────────────

/** A role: what it is responsible for and who it escalates to. Built-in personas ship with Arsenale; teams edit them or add their own. */
export const Persona = named(
  "Persona",
  z.object({
    id: Slug,
    name: z.string().min(1).max(120),
    description: z.string().max(2000).default(""),
    responsibilities: z.array(z.string().max(500)).default([]),
    /** Persona that overdue reviews escalate to. */
    escalatesTo: Slug.nullable().default(null),
    /** Default delegate templates for people who take this persona. */
    delegateTemplates: z.object({ decision: Id.optional(), prioritization: Id.optional() }).default({}),
    origin: z.enum(["builtin", "custom"]),
    /** For a customised copy: the persona it started from. */
    basedOn: Slug.optional(),
    archived: z.boolean().default(false),
    ...record,
  }),
);

// ── Delegates ───────────────────────────────────────────────────────────────

/** Hard limits for a decision delegate, checked in code before and after the model is asked. */
export const DecisionLimits = named(
  "DecisionLimits",
  z.object({
    /** Highest artifact risk it may act on. Above this it always leaves the review to the person. */
    maxRisk: Risk.default("low"),
    /** Whether it may reject. When false it can only approve or defer. */
    mayReject: z.boolean().default(false),
    /** Minimum model confidence (0–1) to act instead of deferring. */
    minConfidence: z.number().min(0).max(1).default(0.8),
    /** If set, only these artifact kinds are eligible. */
    artifactKinds: z.array(z.string()).nullable().default(null),
  }),
);

/** What a prioritization delegate may change. It never reviews anything. */
export const PrioritizationLimits = named(
  "PrioritizationLimits",
  z.object({
    /** Rank the person's review queue. Affects only their own view. */
    rankQueue: z.boolean().default(true),
    /** Set the priority of proposals the person made. Never overrides a priority a person pinned. */
    setProposalPriority: z.boolean().default(false),
  }),
);

const templateBase = {
  id: Id,
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(""),
  /** The delegate's instructions (markdown), written as the person: "Approve when…". */
  instructions: Markdown,
  origin: z.enum(["builtin", "custom"]),
  ...record,
};

/** A reusable starting point for a person's delegate. Personas point at their default templates. */
export const DelegateTemplate = named(
  "DelegateTemplate",
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("decision"), limits: DecisionLimits, ...templateBase }),
    z.object({ kind: z.literal("prioritization"), limits: PrioritizationLimits, ...templateBase }),
  ]),
);

const delegateBase = {
  id: Id,
  personId: Id,
  /** Off by default: a person opts in. */
  enabled: z.boolean(),
  instructions: Markdown,
  /** Version of instructions + limits + enabled. Every change is a new version; versions are kept. */
  version: z.int().min(0),
  /** The template it was created from, if any. */
  templateId: Id.optional(),
  /** LLM provider and model; unset means the workspace default. */
  provider: z.object({ id: z.string(), model: z.string().optional() }).optional(),
  ...record,
};

/** One of a person's own agents. Each person has at most one delegate of each kind. Only that person can change it. */
export const PersonDelegate = named(
  "PersonDelegate",
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("decision"), limits: DecisionLimits, ...delegateBase }),
    z.object({ kind: z.literal("prioritization"), limits: PrioritizationLimits, ...delegateBase }),
  ]),
);

/** An immutable snapshot of a delegate at one version, so any delegate action can be traced to the exact rules behind it. */
export const DelegateVersion = named(
  "DelegateVersion",
  z.object({
    id: Id,
    delegateId: Id,
    personId: Id,
    kind: DelegateKind,
    version: z.int().min(1),
    enabled: z.boolean(),
    instructions: Markdown,
    limits: z.union([DecisionLimits, PrioritizationLimits]),
    sha256: z.string(),
    changedBy: Actor,
    at: Timestamp,
  }),
);

/** The record of one delegate run: what it decided and why. Deferrals and skips are recorded too. */
export const DelegateRun = named(
  "DelegateRun",
  z.object({
    id: Id,
    delegateId: Id,
    personId: Id,
    kind: DelegateKind,
    version: z.int().min(1),
    subject: z.object({ type: z.enum(["artifact", "queue"]), id: Id }),
    outcome: z.enum(["approve", "reject", "defer", "skipped", "ranked", "error"]),
    rationale: z.string().default(""),
    confidence: z.number().min(0).max(1).optional(),
    at: Timestamp,
  }),
);

// ── People ──────────────────────────────────────────────────────────────────

export const Role = named(
  "Role",
  z.object({
    personaId: Slug,
    /** Responsibilities this person adds on top of the persona's. */
    responsibilities: z.array(z.string().max(500)).default([]),
    /** If set, the role applies only to proposals touching these systems. */
    systems: z.array(z.string()).optional(),
  }),
);

export const Person = named(
  "Person",
  z.object({
    id: Id,
    name: z.string().min(1).max(200),
    email: z.email().optional(),
    roles: z.array(Role).min(1),
    /** Ids in other tools (github, slack…) for integrations. */
    externalIds: z.record(z.string(), z.string()).default({}),
    active: z.boolean().default(true),
    ...record,
  }),
);

/** Software that does the work: claims proposals and submits artifacts, or reviews artifacts automatically. */
export const Agent = named(
  "Agent",
  z.object({
    id: Id,
    name: z.string().min(1).max(200),
    description: z.string().max(2000).default(""),
    /** Proposal kinds it takes on. Empty means it only reviews. */
    handles: z.array(z.string()).default([]),
    active: z.boolean().default(true),
    ...record,
  }),
);

// ── Proposals ───────────────────────────────────────────────────────────────

/**
 * Built-in proposal kinds. Custom kinds are allowed (any slug).
 * - research: "Can you research what this is about?" The output is a report; nothing is built.
 * - improvement: change an existing system.
 * - new_project: build something new.
 */
export const BUILTIN_PROPOSAL_KINDS = ["research", "improvement", "new_project"] as const;
export const ProposalKind = z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/);

export const Priority = named(
  "Priority",
  z.object({
    level: PriorityLevel,
    setBy: Actor,
    reason: z.string().max(1000).optional(),
    /** Set by a person. Prioritization delegates never change a pinned priority. */
    pinned: z.boolean(),
    at: Timestamp,
  }),
);

/**
 * draft → open → in_progress → completed
 *              ↘ withdrawn (by the proposer, from draft/open/in_progress)
 */
export const ProposalStatus = named("ProposalStatus", z.enum(["draft", "open", "in_progress", "completed", "withdrawn"]));

/** Anything someone wants done, from "research this" to "build a new service". Agents turn proposals into artifacts. */
export const Proposal = named(
  "Proposal",
  z.object({
    id: Id,
    kind: ProposalKind,
    title: z.string().min(1).max(300),
    /** The ask, in the proposer's words. */
    body: Markdown.default(""),
    proposedBy: Actor,
    /** Systems (codebases, services) it concerns. Free-form ids until systems are modelled. */
    systems: z.array(z.string()).default([]),
    status: ProposalStatus,
    priority: Priority.optional(),
    /** The agent working on it. */
    claimedBy: Id.optional(),
    /** A proposal can be split into child proposals. */
    parentId: Id.optional(),
    labels: z.array(z.string()).default([]),
    closedReason: z.string().optional(),
    ...record,
  }),
);

// ── Artifacts and reviews ───────────────────────────────────────────────────

/** Common artifact kinds. Custom kinds are allowed. */
export const BUILTIN_ARTIFACT_KINDS = ["report", "plan", "design", "change", "release", "note"] as const;
export const ArtifactKind = z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/);

export const ArtifactContent = named(
  "ArtifactContent",
  z.discriminatedUnion("format", [
    z.object({ format: z.literal("markdown"), body: Markdown }),
    z.object({ format: z.literal("text"), body: z.string().max(200_000) }),
    z.object({ format: z.literal("json"), body: z.unknown() }),
    /** Content that lives elsewhere: a pull request, a document, a build. */
    z.object({ format: z.literal("link"), url: z.url(), mediaType: z.string().optional() }),
  ]),
);

/** A reviewer group in a policy. */
export const ReviewerGroup = named(
  "ReviewerGroup",
  z.discriminatedUnion("type", [
    /** Anyone holding this persona (scoped by the role's systems, if any). */
    z.object({ type: z.literal("persona"), id: Slug }),
    /** The person who made the proposal. Typical for research. */
    z.object({ type: z.literal("proposer") }),
    /** An automated reviewer (tests, a reviewer agent). */
    z.object({ type: z.literal("agent"), id: Id }),
  ]),
);

export const ReviewMode = named(
  "ReviewMode",
  z.enum(["single", "any", "all", "quorum", "sequential"]),
  "single: the first verdict decides. any: one approval (a rejection decides when veto is on). all: every group approves; any rejection decides. quorum: N approvals or N rejections. sequential: groups approve in order.",
);

/** How the artifacts a policy matches are reviewed. The most specific matching policy wins (artifact kind outweighs proposal kind, which outweighs risk). */
export const ReviewPolicy = named(
  "ReviewPolicy",
  z.object({
    id: Slug,
    description: z.string().default(""),
    /** All given keys must equal the artifact's. An empty match is the fallback. */
    match: z.object({ artifactKind: z.string().optional(), proposalKind: z.string().optional(), risk: Risk.optional() }).default({}),
    /** "none": artifacts are approved by policy on submission. */
    review: z.enum(["required", "none"]).default("required"),
    mode: ReviewMode.default("single"),
    reviewers: z.array(ReviewerGroup).default([]),
    quorum: z.int().min(1).optional(),
    veto: z.boolean().optional(),
    slaHours: z.number().positive().default(24),
    /** What happens when the SLA runs out. */
    onTimeout: z.enum(["escalate", "approve", "reject", "none"]).default("escalate"),
    ...record,
  }),
);

/** How an artifact ended up approved or rejected. */
export const Resolution = named(
  "Resolution",
  z.object({
    verdict: z.enum(["approved", "rejected"]),
    /**
     * policy: no review required. delegate: a person's decision delegate decided. human: a person decided.
     * agent: an automated reviewer decided. timeout: the SLA ran out and the policy decided.
     */
    via: z.enum(["policy", "delegate", "human", "agent", "timeout"]),
    by: Actor.optional(),
    comment: z.string().optional(),
    at: Timestamp,
  }),
);

/**
 * in_review → approved | rejected      (by reviews, policy or timeout)
 * in_review → withdrawn                (by the agent that produced it)
 * rejected  → superseded               (when a new revision is submitted)
 */
export const ArtifactStatus = named("ArtifactStatus", z.enum(["in_review", "approved", "rejected", "superseded", "withdrawn"]));

/** The output of work on a proposal. Artifacts are what people (or their delegates) review. */
export const Artifact = named(
  "Artifact",
  z.object({
    id: Id,
    proposalId: Id,
    kind: ArtifactKind,
    title: z.string().min(1).max(300),
    summary: z.string().max(5000).default(""),
    content: ArtifactContent,
    attachments: z.array(z.object({ name: z.string(), url: z.url(), mediaType: z.string().optional() })).default([]),
    risk: Risk.default("medium"),
    /** The producer's recommendation to reviewers. */
    recommendation: z.string().max(2000).optional(),
    /** 1 for the first submission; a resubmission after rejection is the next revision. */
    revision: z.int().min(1),
    supersedes: Id.optional(),
    producedBy: Actor,
    status: ArtifactStatus,
    /** The review rules, copied from the policy at submission so later policy edits don't change open reviews. */
    review: z.object({
      policyId: Slug,
      required: z.boolean(),
      mode: ReviewMode,
      reviewers: z.array(ReviewerGroup),
      quorum: z.int().optional(),
      veto: z.boolean().optional(),
      dueAt: Timestamp,
      onTimeout: z.enum(["escalate", "approve", "reject", "none"]),
      /** Personas it escalated to after the SLA ran out. Any of them can then decide alone. */
      escalatedTo: z.array(Slug).default([]),
    }),
    resolution: Resolution.optional(),
    metadata: z.record(z.string(), z.unknown()).default({}),
    ...record,
  }),
);

/** One verdict on an artifact. Rejections must say why. */
export const Review = named(
  "Review",
  z.object({
    id: Id,
    artifactId: Id,
    actor: Actor,
    /** The reviewer group the verdict counts toward, e.g. `persona:software-engineer`, `proposer`, `agent:ci`, or `escalation:people-manager`. */
    group: z.string(),
    verdict: z.enum(["approve", "reject"]),
    comment: z.string().max(10_000).default(""),
    /** Delegate reviews: the model's confidence. */
    confidence: z.number().min(0).max(1).optional(),
    at: Timestamp,
  }),
);

/**
 * A person's to-do: an artifact waiting on them.
 * delegate_pending → (delegate decides) resolved | (delegate defers) awaiting_human → resolved
 * Any state → cancelled when the review no longer needs this person.
 */
export const QueueItem = named(
  "QueueItem",
  z.object({
    id: Id,
    personId: Id,
    artifactId: Id,
    proposalId: Id,
    group: z.string(),
    state: z.enum(["delegate_pending", "awaiting_human", "resolved", "cancelled"]),
    dueAt: Timestamp,
    /** Set by the person's prioritization delegate. */
    priority: z
      .object({ level: PriorityLevel, reason: z.string(), delegateId: Id, version: z.int(), rank: z.int().min(0), at: Timestamp })
      .optional(),
    /** Why the decision delegate left it to the person. */
    deferredBecause: z.string().optional(),
    ...record,
  }),
);

export const Event = named(
  "Event",
  z.object({
    seq: z.int().min(1),
    at: Timestamp,
    /** Dotted name, e.g. `artifact.submitted`, `review.recorded`, `delegate.updated`. */
    type: z.string(),
    actor: Actor,
    subject: z.object({ type: z.string(), id: Id }),
    data: z.record(z.string(), z.unknown()).default({}),
  }),
);

// ── Types ───────────────────────────────────────────────────────────────────

export type Actor = z.infer<typeof Actor>;
export type Risk = z.infer<typeof Risk>;
export type PriorityLevel = z.infer<typeof PriorityLevel>;
export type DelegateKind = z.infer<typeof DelegateKind>;
export type Persona = z.infer<typeof Persona>;
export type DecisionLimits = z.infer<typeof DecisionLimits>;
export type PrioritizationLimits = z.infer<typeof PrioritizationLimits>;
export type DelegateTemplate = z.infer<typeof DelegateTemplate>;
export type PersonDelegate = z.infer<typeof PersonDelegate>;
export type DecisionDelegate = Extract<PersonDelegate, { kind: "decision" }>;
export type PrioritizationDelegate = Extract<PersonDelegate, { kind: "prioritization" }>;
export type DelegateVersion = z.infer<typeof DelegateVersion>;
export type DelegateRun = z.infer<typeof DelegateRun>;
export type Role = z.infer<typeof Role>;
export type Person = z.infer<typeof Person>;
export type Agent = z.infer<typeof Agent>;
export type Priority = z.infer<typeof Priority>;
export type ProposalStatus = z.infer<typeof ProposalStatus>;
export type Proposal = z.infer<typeof Proposal>;
export type ArtifactContent = z.infer<typeof ArtifactContent>;
export type ReviewerGroup = z.infer<typeof ReviewerGroup>;
export type ReviewMode = z.infer<typeof ReviewMode>;
export type ReviewPolicy = z.infer<typeof ReviewPolicy>;
export type Resolution = z.infer<typeof Resolution>;
export type ArtifactStatus = z.infer<typeof ArtifactStatus>;
export type Artifact = z.infer<typeof Artifact>;
export type Review = z.infer<typeof Review>;
export type QueueItem = z.infer<typeof QueueItem>;
export type Event = z.infer<typeof Event>;
