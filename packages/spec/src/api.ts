/**
 * Request bodies for the Arsenale API. Like the models, these are part of the spec: any server
 * implementing it accepts these shapes.
 */
import { z } from "zod/v4";
import {
  Artifact,
  ArtifactContent,
  QueueItem,
  Review,
  ArtifactKind,
  Id,
  Markdown,
  PersonDelegate,
  PriorityLevel,
  ProposalKind,
  ReviewerGroup,
  Risk,
  Role,
  Slug,
  named,
} from "./models";


/** Partial limits with no defaults, so a patch only changes the keys it names. Strict, so it is clear which kind they belong to. */
export const DecisionLimitsPatch = named(
  "DecisionLimitsPatch",
  z.strictObject({ maxRisk: Risk.optional(), mayReject: z.boolean().optional(), minConfidence: z.number().min(0).max(1).optional(), artifactKinds: z.array(z.string()).nullable().optional() }),
);
export const PrioritizationLimitsPatch = named(
  "PrioritizationLimitsPatch",
  z.strictObject({ rankQueue: z.boolean().optional(), setProposalPriority: z.boolean().optional() }),
);
const LimitsPatch = z.union([DecisionLimitsPatch, PrioritizationLimitsPatch]);

/** Updates carry the `rev` the client last read; a stale rev is a 409 conflict. */
const rev = { rev: z.int().min(1) };

export const PersonaCreate = named(
  "PersonaCreate",
  z.object({
    id: Slug,
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    responsibilities: z.array(z.string().max(500)).optional(),
    escalatesTo: Slug.nullable().optional(),
    delegateTemplates: z.object({ decision: Id.optional(), prioritization: Id.optional() }).optional(),
    /** Start from a copy of this persona; given fields override the copy. */
    basedOn: Slug.optional(),
  }),
);
export const PersonaPatch = named(
  "PersonaPatch",
  z.object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    responsibilities: z.array(z.string().max(500)).optional(),
    escalatesTo: Slug.nullable().optional(),
    /** Merged per kind: naming one kind keeps the other. */
    delegateTemplates: z.object({ decision: Id.optional(), prioritization: Id.optional() }).optional(),
    archived: z.boolean().optional(),
    ...rev,
  }),
);

export const DelegateTemplateCreate = named(
  "DelegateTemplateCreate",
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("decision"), name: z.string().min(1), description: z.string().optional(), instructions: Markdown, limits: DecisionLimitsPatch.optional() }),
    z.object({ kind: z.literal("prioritization"), name: z.string().min(1), description: z.string().optional(), instructions: Markdown, limits: PrioritizationLimitsPatch.optional() }),
  ]),
);
export const DelegateTemplatePatch = named(
  "DelegateTemplatePatch",
  z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    instructions: Markdown.optional(),
    /** Merged into the template's limits; keys must belong to the template's kind. */
    limits: LimitsPatch.optional(),
    ...rev,
  }),
);

export const PersonCreate = named(
  "PersonCreate",
  z.object({
    id: Id.optional(),
    name: z.string().min(1).max(200),
    email: z.email().optional(),
    roles: z.array(Role).min(1),
    externalIds: z.record(z.string(), z.string()).optional(),
  }),
);
export const PersonPatch = named(
  "PersonPatch",
  z.object({
    name: z.string().min(1).max(200).optional(),
    email: z.email().optional(),
    roles: z.array(Role).min(1).optional(),
    externalIds: z.record(z.string(), z.string()).optional(),
    active: z.boolean().optional(),
    ...rev,
  }),
);

export const AgentCreate = named(
  "AgentCreate",
  z.object({ id: Id.optional(), name: z.string().min(1).max(200), description: z.string().optional(), handles: z.array(ProposalKind).optional() }),
);
export const AgentPatch = named(
  "AgentPatch",
  z.object({ name: z.string().min(1).optional(), description: z.string().optional(), handles: z.array(ProposalKind).optional(), active: z.boolean().optional(), ...rev }),
);

export const DelegateUpdate = named(
  "DelegateUpdate",
  z.object({
    enabled: z.boolean().optional(),
    instructions: Markdown.optional(),
    /** Merged into the current limits. */
    limits: LimitsPatch.optional(),
    /** Replace instructions and limits with this template's (before any fields above apply). */
    fromTemplate: Id.optional(),
    /** `null` goes back to the workspace default provider. */
    provider: z.object({ id: z.string(), model: z.string().optional() }).nullable().optional(),
    /** The version the client last read. A stale version is a 409 conflict. */
    expectedVersion: z.int().min(0).optional(),
  }),
);

export const ReviewPolicyCreate = named(
  "ReviewPolicyCreate",
  z.object({
    id: Slug,
    description: z.string().optional(),
    match: z.object({ artifactKind: z.string().optional(), proposalKind: z.string().optional(), risk: Risk.optional() }).optional(),
    review: z.enum(["required", "none"]).optional(),
    mode: z.enum(["single", "any", "all", "quorum", "sequential"]).optional(),
    reviewers: z.array(ReviewerGroup).optional(),
    quorum: z.int().min(1).optional(),
    veto: z.boolean().optional(),
    slaHours: z.number().positive().optional(),
    onTimeout: z.enum(["escalate", "approve", "reject", "none"]).optional(),
  }),
);
export const ReviewPolicyPatch = named("ReviewPolicyPatch", ReviewPolicyCreate.omit({ id: true }).extend(rev));

export const ProposalCreate = named(
  "ProposalCreate",
  z.object({
    kind: ProposalKind,
    title: z.string().min(1).max(300),
    body: Markdown.optional(),
    systems: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    parentId: Id.optional(),
    /** false keeps it as a draft; agents only see open proposals. Default true. */
    submit: z.boolean().optional(),
  }),
);
export const ProposalPatch = named(
  "ProposalPatch",
  z.object({ title: z.string().min(1).max(300).optional(), body: Markdown.optional(), systems: z.array(z.string()).optional(), labels: z.array(z.string()).optional(), ...rev }),
);
export const PriorityInput = named(
  "ProposalPriorityUpdate",
  z.object({
    /** `null` removes a pin and hands the priority back to the proposer's prioritization delegate. */
    level: PriorityLevel.nullable(),
    reason: z.string().max(1000).optional(),
  }),
);
export const ReasonInput = named("Reason", z.object({ reason: z.string().max(2000).optional() }));

export const ArtifactCreate = named(
  "ArtifactCreate",
  z.object({
    kind: ArtifactKind,
    title: z.string().min(1).max(300),
    summary: z.string().max(5000).optional(),
    content: ArtifactContent,
    attachments: z.array(z.object({ name: z.string(), url: z.url(), mediaType: z.string().optional() })).optional(),
    risk: Risk.optional(),
    recommendation: z.string().max(2000).optional(),
    /** The rejected artifact this revises. */
    supersedes: Id.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
);

export const ReviewCreate = named(
  "ReviewCreate",
  z
    .object({
      verdict: z.enum(["approve", "reject"]),
      comment: z.string().max(10_000).optional(),
      /** Which reviewer group the verdict is for, when the reviewer belongs to more than one. */
      group: z.string().optional(),
    })
    .refine((r) => r.verdict === "approve" || !!r.comment?.trim(), { message: "a rejection needs a comment", path: ["comment"] }),
);

// Responses
export const QueueEntry = named(
  "QueueEntry",
  QueueItem.extend({ artifact: Artifact, proposal: z.object({ id: Id, kind: z.string(), title: z.string() }) }),
);
export const Queue = named(
  "Queue",
  z.object({
    /** "delegate" when the person's prioritization delegate ordered it; otherwise soonest deadline first. */
    orderedBy: z.enum(["delegate", "deadline"]),
    items: z.array(QueueEntry),
  }),
);
export const ReviewResult = named("ReviewResult", z.object({ review: Review, artifact: Artifact }));
export const DelegatePair = named("DelegatePair", z.object({ decision: PersonDelegate, prioritization: PersonDelegate }));

export type PersonaCreate = z.input<typeof PersonaCreate>;
export type PersonaPatch = z.input<typeof PersonaPatch>;
export type DelegateTemplateCreate = z.input<typeof DelegateTemplateCreate>;
export type DelegateTemplatePatch = z.input<typeof DelegateTemplatePatch>;
export type PersonCreate = z.input<typeof PersonCreate>;
export type PersonPatch = z.input<typeof PersonPatch>;
export type AgentCreate = z.input<typeof AgentCreate>;
export type AgentPatch = z.input<typeof AgentPatch>;
export type DelegateUpdate = z.input<typeof DelegateUpdate>;
export type ReviewPolicyCreate = z.input<typeof ReviewPolicyCreate>;
export type ReviewPolicyPatch = z.input<typeof ReviewPolicyPatch>;
export type ProposalCreate = z.input<typeof ProposalCreate>;
export type ProposalPatch = z.input<typeof ProposalPatch>;
export type PriorityInput = z.input<typeof PriorityInput>;
export type ArtifactCreate = z.input<typeof ArtifactCreate>;
export type ReviewCreate = z.input<typeof ReviewCreate>;
export type QueueEntry = z.infer<typeof QueueEntry>;
export type Queue = z.infer<typeof Queue>;
