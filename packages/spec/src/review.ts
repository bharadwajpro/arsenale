/**
 * Review rules as pure functions. Any implementation of the spec should give the same answers
 * for the same inputs; the engine uses these directly.
 */
import type { Actor, Artifact, Person, Proposal, Review, ReviewerGroup, ReviewPolicy, Risk } from "./models";

export type ReviewRules = Artifact["review"];
export type ReviewOutcome = "pending" | "approved" | "rejected";

/** Stable key for a reviewer group: `persona:<id>`, `proposer` or `agent:<id>`. Reviews count toward a key. */
export const groupKey = (g: ReviewerGroup): string => (g.type === "proposer" ? "proposer" : `${g.type}:${g.id}`);
export const escalationKey = (personaId: string) => `escalation:${personaId}`;

/** How much each `match` key adds to a policy's specificity. Distinct powers of two, so there are no ties between different key sets. */
const WEIGHT = { artifactKind: 4, proposalKind: 2, risk: 1 } as const;

/**
 * The most specific policy whose `match` keys all equal the artifact's. Specificity is the sum of
 * the matched keys' weights (artifact kind 4, proposal kind 2, risk 1), so an artifact-kind rule
 * beats a proposal-kind rule. Two policies with the same keys tie; the lower id wins.
 */
export function selectPolicy(
  policies: ReviewPolicy[],
  subject: { artifactKind: string; proposalKind: string; risk: Risk },
): ReviewPolicy | undefined {
  let best: ReviewPolicy | undefined;
  let bestScore = -1;
  for (const p of [...policies].sort((a, b) => a.id.localeCompare(b.id))) {
    const m = p.match;
    const keys = (["artifactKind", "proposalKind", "risk"] as const).filter((k) => m[k] !== undefined);
    const score = keys.reduce((n, k) => n + WEIGHT[k], 0);
    if (keys.every((k) => m[k] === subject[k]) && score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return best;
}

/** Who a review counts as. A delegate's verdict is its person's verdict, so a person and their delegate never both count. */
export function reviewerIdentity(actor: Actor): string {
  switch (actor.type) {
    case "person":
      return `person:${actor.id}`;
    case "delegate":
      return `person:${actor.personId}`;
    case "agent":
      return `agent:${actor.id}`;
    case "system":
      return "system";
  }
}

/** Latest verdict per reviewer, oldest first. A reviewer may change their mind while the review is open. */
function latest(reviews: Review[]): Review[] {
  const m = new Map<string, Review>();
  for (const r of [...reviews].sort((a, b) => a.at.localeCompare(b.at))) {
    m.delete(reviewerIdentity(r.actor));
    m.set(reviewerIdentity(r.actor), r);
  }
  return [...m.values()];
}

/** Reviews → outcome under the artifact's review rules. */
export function evaluate(rules: ReviewRules, reviews: Review[]): ReviewOutcome {
  if (!rules.required) return "approved";
  const counted = latest(reviews);

  // After escalation, anyone holding an escalation persona decides alone.
  const escalation = counted.filter((r) => r.group.startsWith("escalation:"));
  if (escalation.length) return escalation.at(-1)!.verdict === "approve" ? "approved" : "rejected";

  const keys = rules.reviewers.map(groupKey);
  const valid = counted.filter((r) => keys.includes(r.group));
  const approves = valid.filter((r) => r.verdict === "approve");
  const rejects = valid.filter((r) => r.verdict === "reject");

  switch (rules.mode) {
    case "single": {
      const first = valid[0];
      return first ? (first.verdict === "approve" ? "approved" : "rejected") : "pending";
    }
    case "any":
      if (rules.veto && rejects.length) return "rejected";
      // Without veto, rejections are recorded (the producer sees the comments) but only an approval or the SLA decides.
      return approves.length ? "approved" : "pending";
    case "all":
      if (rejects.length) return "rejected";
      return keys.every((k) => approves.some((r) => r.group === k)) ? "approved" : "pending";
    case "quorum": {
      const n = rules.quorum ?? 1;
      if (approves.length >= n) return "approved";
      return rejects.length >= n ? "rejected" : "pending";
    }
    case "sequential": {
      for (const k of keys) {
        const g = valid.filter((r) => r.group === k);
        if (g.some((r) => r.verdict === "reject")) return "rejected";
        if (!g.some((r) => r.verdict === "approve")) return "pending";
      }
      return "approved";
    }
  }
}

/** Groups whose verdicts are still wanted. In sequential mode, only the current stage. */
export function awaitingGroups(rules: ReviewRules, reviews: Review[]): string[] {
  if (evaluate(rules, reviews) !== "pending") return [];
  if (rules.escalatedTo.length) return rules.escalatedTo.map(escalationKey);
  const keys = rules.reviewers.map(groupKey);
  const approved = (k: string) => latest(reviews).some((r) => r.group === k && r.verdict === "approve");
  if (rules.mode === "sequential") {
    const next = keys.find((k) => !approved(k));
    return next ? [next] : [];
  }
  if (rules.mode === "all") return keys.filter((k) => !approved(k));
  return keys;
}

/** Whether a person can review for a group (agents are matched by id by the caller). */
export function eligible(group: string, person: Person, proposal: Proposal): boolean {
  if (!person.active) return false;
  if (group === "proposer") return proposal.proposedBy.type === "person" && proposal.proposedBy.id === person.id;
  const [type, id] = splitKey(group);
  if (type !== "persona" && type !== "escalation") return false;
  return person.roles.some(
    (r) => r.personaId === id && (type === "escalation" || !r.systems || !proposal.systems.length || r.systems.some((s) => proposal.systems.includes(s))),
  );
}

export function splitKey(group: string): [string, string] {
  const i = group.indexOf(":");
  return i === -1 ? [group, ""] : [group.slice(0, i), group.slice(i + 1)];
}

/** What the SLA does to a still-pending review at `now`. */
export function timeout(rules: ReviewRules, now: Date): "none" | "escalate" | "approve" | "reject" {
  if (now.getTime() < new Date(rules.dueAt).getTime()) return "none";
  if (rules.onTimeout === "escalate" && rules.escalatedTo.length) return "none"; // already escalated
  return rules.onTimeout;
}

/** Personas a review escalates to: where each persona reviewer group escalates. */
export function escalationTargets(rules: ReviewRules, personas: { id: string; escalatesTo: string | null }[]): string[] {
  const byId = new Map(personas.map((p) => [p.id, p.escalatesTo]));
  const out = new Set<string>();
  for (const g of rules.reviewers) {
    const t = g.type === "persona" ? byId.get(g.id) : null;
    if (t) out.add(t);
  }
  return [...out];
}

/** How a deciding review's actor maps to a resolution's `via`. */
export function viaOf(actor: Actor): "human" | "delegate" | "agent" | "policy" {
  return actor.type === "person" ? "human" : actor.type === "delegate" ? "delegate" : actor.type === "agent" ? "agent" : "policy";
}
