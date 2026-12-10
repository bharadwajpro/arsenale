/** Delegate guardrails as pure functions: the model can never exceed what these allow. */
import type { Artifact, DecisionDelegate, DecisionLimits, PriorityLevel, Risk } from "./models";

const RISK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };
export const PRIORITY_LEVELS: PriorityLevel[] = ["p0", "p1", "p2", "p3"];
/** Sort key: p0 first; unranked sits with p2 (normal). */
export const priorityRank = (l?: PriorityLevel) => (l ? PRIORITY_LEVELS.indexOf(l) : 2);

export type Judgement = { verdict: "approve" | "reject" | "defer"; confidence: number; rationale: string };

/** Checked before the model is asked. Returns why the delegate must not act, or null. */
export function decisionIneligible(d: DecisionDelegate, artifact: Artifact): string | null {
  if (!d.enabled) return "delegate is off";
  if (!d.instructions.trim()) return "no instructions written";
  if (d.limits.artifactKinds && !d.limits.artifactKinds.includes(artifact.kind)) return `artifact kind ${artifact.kind} is not delegated`;
  if (RISK[artifact.risk] > RISK[d.limits.maxRisk]) return `risk ${artifact.risk} is above the delegate's limit (${d.limits.maxRisk})`;
  return null;
}

/** Checked after the model answers. The result is what actually happens. */
export function applyGuardrails(limits: DecisionLimits, j: Judgement): Judgement {
  if (j.verdict === "defer") return j;
  if (j.confidence < limits.minConfidence) {
    return { ...j, verdict: "defer", rationale: `Confidence ${j.confidence.toFixed(2)} is below ${limits.minConfidence}. ${j.rationale}` };
  }
  if (j.verdict === "reject" && !limits.mayReject) {
    return { ...j, verdict: "defer", rationale: `Would reject, but rejecting is not delegated. ${j.rationale}` };
  }
  if (j.verdict === "reject" && !j.rationale.trim()) return { ...j, verdict: "defer", rationale: "Would reject without saying why." };
  return j;
}
