import { describe, expect, test } from "bun:test";
import {
  applyGuardrails,
  awaitingGroups,
  decisionIneligible,
  eligible,
  evaluate,
  Person,
  Proposal,
  selectPolicy,
  timeout,
  type Actor,
  type Artifact,
  type DecisionDelegate,
  type Review,
  type ReviewPolicy,
  type ReviewRules,
} from "../src";

const now = "2026-12-09T00:00:00.000Z";
const meta = { createdAt: now, updatedAt: now, rev: 1 };
const rules = (r: Partial<ReviewRules>): ReviewRules => ({
  policyId: "p",
  required: true,
  mode: "single",
  reviewers: [{ type: "persona", id: "software-engineer" }],
  dueAt: "2026-12-10T00:00:00.000Z",
  onTimeout: "escalate",
  escalatedTo: [],
  ...r,
});
let n = 0;
const rev = (who: Actor, group: string, verdict: "approve" | "reject"): Review => ({
  id: `rev_${++n}`,
  artifactId: "art_1",
  actor: who,
  group,
  verdict,
  comment: verdict === "reject" ? "no" : "",
  at: new Date(Date.parse(now) + n * 1000).toISOString(),
});
const ada: Actor = { type: "person", id: "ada" };
const linus: Actor = { type: "person", id: "linus" };
const adaDelegate: Actor = { type: "delegate", id: "dlg_1", personId: "ada", kind: "decision", version: 3 };
const SWE = "persona:software-engineer";
const PM = "persona:product-manager";

describe("evaluate", () => {
  test("single: the first verdict decides", () => {
    expect(evaluate(rules({}), [])).toBe("pending");
    expect(evaluate(rules({}), [rev(ada, SWE, "reject")])).toBe("rejected");
  });

  test("a delegate's verdict is its person's: the person can override it, and both never count twice", () => {
    const r = rules({ mode: "quorum", quorum: 2 });
    expect(evaluate(r, [rev(adaDelegate, SWE, "approve"), rev(ada, SWE, "approve")])).toBe("pending");
    expect(evaluate(r, [rev(adaDelegate, SWE, "approve"), rev(linus, SWE, "approve")])).toBe("approved");
  });

  test("any: without veto a rejection waits for approval or the SLA; with veto it decides", () => {
    expect(evaluate(rules({ mode: "any" }), [rev(ada, SWE, "reject")])).toBe("pending");
    expect(evaluate(rules({ mode: "any", veto: true }), [rev(ada, SWE, "reject")])).toBe("rejected");
  });

  test("sequential: groups in order, and only the current stage is awaited", () => {
    const r = rules({ mode: "sequential", reviewers: [{ type: "persona", id: "software-engineer" }, { type: "persona", id: "product-manager" }] });
    expect(awaitingGroups(r, [])).toEqual([SWE]);
    const one = [rev(ada, SWE, "approve")];
    expect(evaluate(r, one)).toBe("pending");
    expect(awaitingGroups(r, one)).toEqual([PM]);
    expect(evaluate(r, [...one, rev({ type: "person", id: "priya" }, PM, "approve")])).toBe("approved");
  });

  test("all: an agent reviewer can reject on its own", () => {
    const r = rules({ mode: "all", reviewers: [{ type: "agent", id: "ci" }, { type: "persona", id: "software-engineer" }] });
    expect(evaluate(r, [rev(ada, SWE, "approve"), rev({ type: "agent", id: "ci" }, "agent:ci", "reject")])).toBe("rejected");
  });

  test("reviews for groups outside the rules do not count; escalation decides alone", () => {
    expect(evaluate(rules({}), [rev(ada, PM, "approve")])).toBe("pending");
    const esc = rules({ escalatedTo: ["people-manager"] });
    expect(awaitingGroups(esc, [])).toEqual(["escalation:people-manager"]);
    expect(evaluate(esc, [rev({ type: "person", id: "maya" }, "escalation:people-manager", "approve")])).toBe("approved");
  });

  test("no review required means approved", () => {
    expect(evaluate(rules({ required: false, reviewers: [] }), [])).toBe("approved");
  });
});

test("selectPolicy: the most specific match wins, the empty match is the fallback", () => {
  const p = (id: string, match: ReviewPolicy["match"]) =>
    ({ id, match, description: "", review: "required", mode: "single", reviewers: [], slaHours: 24, onTimeout: "escalate", ...meta }) as ReviewPolicy;
  const ps = [p("fallback", {}), p("design", { artifactKind: "design" }), p("design-high", { artifactKind: "design", risk: "high" })];
  expect(selectPolicy(ps, { artifactKind: "design", proposalKind: "x", risk: "high" })!.id).toBe("design-high");
  expect(selectPolicy(ps, { artifactKind: "design", proposalKind: "x", risk: "low" })!.id).toBe("design");
  expect(selectPolicy(ps, { artifactKind: "report", proposalKind: "x", risk: "low" })!.id).toBe("fallback");
  // An artifact-kind rule beats a proposal-kind rule, whatever order they are listed in.
  const ps2 = [p("a-research", { proposalKind: "research" }), p("z-note", { artifactKind: "note" })];
  expect(selectPolicy(ps2, { artifactKind: "note", proposalKind: "research", risk: "low" })!.id).toBe("z-note");
});

test("eligible: persona roles respect system scopes; proposer means the proposer", () => {
  const person = Person.parse({ id: "ada", name: "Ada", roles: [{ personaId: "software-engineer", systems: ["billing"] }], ...meta });
  const proposal = Proposal.parse({ id: "prp_1", kind: "research", title: "t", proposedBy: ada, systems: ["search"], status: "open", ...meta });
  expect(eligible(SWE, person, proposal)).toBe(false);
  expect(eligible(SWE, person, { ...proposal, systems: ["billing"] })).toBe(true);
  expect(eligible("proposer", person, proposal)).toBe(true);
  expect(eligible("proposer", person, { ...proposal, proposedBy: linus })).toBe(false);
});

test("timeout follows the policy and escalates only once", () => {
  const late = new Date("2026-12-11T00:00:00.000Z");
  expect(timeout(rules({}), new Date(now))).toBe("none");
  expect(timeout(rules({}), late)).toBe("escalate");
  expect(timeout(rules({ escalatedTo: ["people-manager"] }), late)).toBe("none");
  expect(timeout(rules({ onTimeout: "approve" }), late)).toBe("approve");
});

describe("decision delegate guardrails", () => {
  const d = {
    kind: "decision",
    id: "dlg_1",
    personId: "ada",
    enabled: true,
    instructions: "Approve docs.",
    version: 1,
    limits: { maxRisk: "low", mayReject: false, minConfidence: 0.8, artifactKinds: null },
    ...meta,
  } as DecisionDelegate;
  const art = { kind: "report", risk: "low" } as Artifact;

  test("off, unwritten, out-of-scope or too risky: not eligible", () => {
    expect(decisionIneligible(d, art)).toBeNull();
    expect(decisionIneligible({ ...d, enabled: false }, art)).toContain("off");
    expect(decisionIneligible({ ...d, instructions: " " }, art)).toContain("instructions");
    expect(decisionIneligible({ ...d, limits: { ...d.limits, artifactKinds: ["design"] } }, art)).toContain("not delegated");
    expect(decisionIneligible(d, { ...art, risk: "medium" })).toContain("above");
  });

  test("low confidence and unallowed rejections become deferrals", () => {
    expect(applyGuardrails(d.limits, { verdict: "approve", confidence: 0.5, rationale: "" }).verdict).toBe("defer");
    expect(applyGuardrails(d.limits, { verdict: "reject", confidence: 1, rationale: "bad" }).verdict).toBe("defer");
    expect(applyGuardrails({ ...d.limits, mayReject: true }, { verdict: "reject", confidence: 1, rationale: "bad" }).verdict).toBe("reject");
    expect(applyGuardrails(d.limits, { verdict: "approve", confidence: 0.9, rationale: "fits" }).verdict).toBe("approve");
  });
});

test("the committed JSON Schemas match the code (run `bun run generate` in packages/spec)", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { jsonSchemas } = await import("../src/json-schema");
  const dir = join(import.meta.dir, "../../../spec/schemas");
  const files = jsonSchemas();
  expect(readdirSync(dir).sort()).toEqual(Object.keys(files).sort());
  for (const [name, text] of Object.entries(files)) expect(readFileSync(join(dir, name), "utf8")).toBe(text);
});
