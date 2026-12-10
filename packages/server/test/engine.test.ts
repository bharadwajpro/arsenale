import { describe, expect, test } from "bun:test";
import { Engine, seedDefaults } from "../src";
import { agent, md, person, setup } from "./helpers";

const ada = person("ada");
const researcher = agent("researcher");
const builder = agent("builder");

/** ada asks for research; the researcher agent claims it and submits a report. */
async function researchReport(engine: Engine, risk: "low" | "medium" | "high" = "low") {
  const proposal = await engine.createProposal(ada, { kind: "research", title: "What is WebTransport?", body: "Can you research what this is about?" });
  const artifact = await engine.submitArtifact(researcher, proposal.id, { kind: "report", title: "WebTransport overview", summary: "HTTP/3-based transport", content: md("# Findings\n…"), risk });
  await engine.idle();
  return { proposal: await engine.getProposal(proposal.id), artifact: await engine.getArtifact(artifact.id) };
}

describe("defaults", () => {
  test("built-in personas, delegate templates and review policies are seeded once and never overwritten", async () => {
    const { engine } = await setup();
    expect((await engine.listPersonas()).map((p) => p.id).sort()).toEqual(["people-manager", "product-manager", "project-manager", "software-engineer"]);
    expect(await engine.listTemplates()).toHaveLength(8);
    const swe = await engine.getPersona("software-engineer");
    expect(swe.delegateTemplates).toEqual({ decision: "tpl_decision_software-engineer", prioritization: "tpl_prioritization_software-engineer" });

    await engine.updatePersona(ada, "software-engineer", { responsibilities: ["Our own list"], rev: swe.rev });
    expect((await seedDefaults(engine)).added).toEqual([]);
    expect((await engine.getPersona("software-engineer")).responsibilities).toEqual(["Our own list"]);
  });
});

describe("personas", () => {
  test("customise by copying a built-in; escalation loops are refused", async () => {
    const { engine } = await setup();
    const sec = await engine.createPersona(ada, { id: "security-engineer", basedOn: "software-engineer", responsibilities: ["Review anything touching auth"] });
    expect(sec).toMatchObject({ origin: "custom", basedOn: "software-engineer", name: "Software Engineer (custom)", escalatesTo: "people-manager" });
    expect(sec.delegateTemplates.decision).toBe("tpl_decision_software-engineer");

    const pm = await engine.getPersona("people-manager");
    await expect(engine.updatePersona(ada, "people-manager", { escalatesTo: "security-engineer", rev: pm.rev })).rejects.toThrow("loop");
    await expect(engine.updatePersona(ada, "people-manager", { name: "x", rev: pm.rev + 5 })).rejects.toThrow("has changed");
  });

  test("agents cannot change workspace setup", async () => {
    const { engine } = await setup();
    await expect(engine.createPersona(researcher, { id: "x", name: "X" })).rejects.toThrow("agents cannot");
    await expect(engine.registerAgent(researcher, { name: "Y" })).rejects.toThrow("agents cannot");
  });
});

describe("person delegates", () => {
  test("every person has a decision and a prioritization delegate: off, from their persona's templates", async () => {
    const { engine } = await setup();
    const d = await engine.getDelegate("priya", "decision");
    const p = await engine.getDelegate("priya", "prioritization");
    expect(d).toMatchObject({ kind: "decision", enabled: false, version: 0, templateId: "tpl_decision_product-manager" });
    expect(d.instructions).toContain("Decision criteria: Product Manager");
    expect(p).toMatchObject({ kind: "prioritization", enabled: false, version: 0, limits: { rankQueue: true, setProposalPriority: false } });
  });

  test("only the person can change them; every change is a kept version; templates can be swapped in", async () => {
    const { engine } = await setup();
    await expect(engine.updateDelegate(ada, "priya", "decision", { enabled: true })).rejects.toThrow("only the person");
    await engine.updateDelegate(person("priya"), "priya", "decision", { instructions: "v1" });
    await engine.updateDelegate(person("priya"), "priya", "decision", { fromTemplate: "tpl_decision_project-manager", limits: { maxRisk: "medium" } });
    const d = await engine.getDelegate("priya", "decision");
    expect(d).toMatchObject({ version: 2, templateId: "tpl_decision_project-manager", limits: { maxRisk: "medium" } });
    expect(d.instructions).toContain("Project Manager");
    expect((await engine.delegateVersions("priya", "decision")).map((v) => v.version)).toEqual([2, 1]);

    await expect(engine.updateDelegate(person("priya"), "priya", "decision", { expectedVersion: 1 })).rejects.toThrow("version 2");
    await expect(engine.updateDelegate(person("priya"), "priya", "decision", { fromTemplate: "tpl_prioritization_product-manager" })).rejects.toThrow("prioritization");
    await expect(engine.updateDelegate(person("priya"), "priya", "prioritization", { limits: { maxRisk: "high" } as never })).rejects.toThrow("do not fit");
  });
});

describe("the five ways an artifact is decided", () => {
  test("approved by a human: research comes back to the proposer", async () => {
    const { engine } = await setup();
    const { proposal, artifact } = await researchReport(engine);
    expect(proposal).toMatchObject({ status: "in_progress", claimedBy: "researcher" });
    expect(artifact.review).toMatchObject({ policyId: "research-report", mode: "single" });

    const q = await engine.queue("ada");
    expect(q.items.map((i) => [i.artifactId, i.state, i.group])).toEqual([[artifact.id, "awaiting_human", "proposer"]]);
    expect((await engine.queue("linus")).items).toHaveLength(0);

    const { artifact: done } = await engine.reviewArtifact(ada, artifact.id, { verdict: "approve" });
    expect(done.status).toBe("approved");
    expect(done.resolution).toMatchObject({ verdict: "approved", via: "human", by: ada });
    expect((await engine.queue("ada")).items).toHaveLength(0);

    await engine.completeProposal(researcher, proposal.id);
    expect((await engine.getProposal(proposal.id)).status).toBe("completed");
  });

  test("rejected by a human with comments; the agent submits a revision", async () => {
    const { engine } = await setup();
    const { proposal, artifact } = await researchReport(engine);
    await expect(engine.reviewArtifact(ada, artifact.id, { verdict: "reject" })).rejects.toThrow("needs a comment");
    const { artifact: rejected } = await engine.reviewArtifact(ada, artifact.id, { verdict: "reject", comment: "Compare it with WebSockets." });
    expect(rejected.resolution).toMatchObject({ verdict: "rejected", via: "human", comment: "Compare it with WebSockets." });

    const v2 = await engine.submitArtifact(researcher, proposal.id, { kind: "report", title: "WebTransport vs WebSockets", content: md("…"), supersedes: artifact.id, risk: "low" });
    expect(v2.revision).toBe(2);
    expect((await engine.getArtifact(artifact.id)).status).toBe("superseded");
    expect((await engine.queue("ada")).items.map((i) => i.artifactId)).toEqual([v2.id]);
  });

  test("auto-approved by the person's decision delegate", async () => {
    const { engine, calls } = await setup({ decision: () => ({ verdict: "approve", confidence: 0.95, rationale: "Answers the question with sources." }) });
    await engine.updateDelegate(ada, "ada", "decision", { enabled: true });
    const { artifact } = await researchReport(engine, "low");
    expect(calls.decision).toBe(1);
    expect(artifact.status).toBe("approved");
    expect(artifact.resolution).toMatchObject({ via: "delegate", by: { type: "delegate", personId: "ada", kind: "decision", version: 1 } });
    const [review] = await engine.listReviews(artifact.id);
    expect(review).toMatchObject({ verdict: "approve", confidence: 0.95, group: "proposer" });
    expect((await engine.delegateRuns("ada", "decision"))[0]).toMatchObject({ outcome: "approve", version: 1 });
  });

  test("rejected by the delegate with comments, only when the person allows it", async () => {
    const { engine } = await setup({ decision: () => ({ verdict: "reject", confidence: 0.99, rationale: "No sources cited." }) });
    await engine.updateDelegate(ada, "ada", "decision", { enabled: true });
    const first = await researchReport(engine);
    expect(first.artifact.status).toBe("in_review"); // mayReject is off: it deferred
    expect((await engine.queue("ada")).items[0]).toMatchObject({ state: "awaiting_human", deferredBecause: expect.stringContaining("rejecting is not delegated") });

    await engine.updateDelegate(ada, "ada", "decision", { limits: { mayReject: true } });
    await engine.idle(); // the new version retries what it deferred
    const art = await engine.getArtifact(first.artifact.id);
    expect(art.resolution).toMatchObject({ verdict: "rejected", via: "delegate", comment: "No sources cited." });
  });

  test("approved by policy: notes need no review", async () => {
    const { engine } = await setup();
    const p = await engine.createProposal(ada, { kind: "improvement", title: "Speed up CI" });
    const note = await engine.submitArtifact(builder, p.id, { kind: "note", title: "Started", content: md("Profiling the test suite.") });
    expect(note).toMatchObject({ status: "approved", resolution: { via: "policy" } });
  });

  test("rejected by an agent reviewer", async () => {
    const { engine } = await setup();
    await engine.registerAgent(ada, { id: "ci", name: "CI" });
    await engine.createPolicy(ada, { id: "change-with-ci", match: { artifactKind: "change", proposalKind: "improvement" }, mode: "all", reviewers: [{ type: "agent", id: "ci" }, { type: "persona", id: "software-engineer" }] });
    const p = await engine.createProposal(ada, { kind: "improvement", title: "Speed up CI" });
    const change = await engine.submitArtifact(builder, p.id, { kind: "change", title: "Parallel tests", content: { format: "link", url: "https://example.com/pr/1" } });
    await expect(engine.reviewArtifact(agent("builder"), change.id, { verdict: "approve" })).rejects.toThrow("not waiting on you");
    const { artifact } = await engine.reviewArtifact(agent("ci"), change.id, { verdict: "reject", comment: "3 tests fail." });
    expect(artifact.resolution).toMatchObject({ verdict: "rejected", via: "agent", by: { type: "agent", id: "ci" } });
    expect((await engine.queue("linus")).items).toHaveLength(0); // queues are cleared
  });
});

describe("delegates run by an MCP client (no model on the server)", () => {
  test("eligible items wait for the client's answer; the server still applies the person's limits", async () => {
    const { engine } = await setup({}, { model: false });
    await engine.updateDelegate(ada, "ada", "decision", { enabled: true });
    const { artifact } = await researchReport(engine, "low");
    const [item] = (await engine.queue("ada")).items;
    expect(item!.state).toBe("delegate_pending");

    const req = await engine.decisionRequest(item!.id);
    if (!req.ok) throw new Error(req.reason);
    expect(req.prompt).toContain("Decision criteria: Software Engineer");
    expect(req.prompt).toContain("WebTransport overview");

    // A rejection the person has not delegated becomes a deferral.
    const r = await engine.applyDecision(item!.id, { verdict: "reject", confidence: 1, rationale: "No sources." }, req.delegate.version);
    expect(r.outcome).toBe("defer");
    expect((await engine.queue("ada")).items[0]!.state).toBe("awaiting_human");
    expect((await engine.getArtifact(artifact.id)).status).toBe("in_review");

    // A stale version is refused.
    await expect(engine.applyDecision(item!.id, { verdict: "approve", confidence: 1, rationale: "ok" }, 7)).rejects.toThrow("version");
    const ok = await engine.applyDecision(item!.id, { verdict: "approve", confidence: 0.9, rationale: "Answers the question." }, req.delegate.version);
    expect(ok.artifact.resolution).toMatchObject({ via: "delegate" });
  });

  test("items above the delegate's limits go straight to the person", async () => {
    const { engine } = await setup({}, { model: false });
    await engine.updateDelegate(ada, "ada", "decision", { enabled: true });
    await researchReport(engine, "high");
    expect((await engine.queue("ada")).items[0]).toMatchObject({ state: "awaiting_human", deferredBecause: expect.stringContaining("above") });
  });

  test("a client ranks the person's queue", async () => {
    const { engine } = await setup({}, { model: false });
    const a = await researchReport(engine);
    const b = await researchReport(engine);
    await engine.updateDelegate(ada, "ada", "prioritization", { enabled: true });
    const req = await engine.prioritizationRequest("ada");
    if (!req.ok) throw new Error(req.reason);
    const [qa, qb] = req.items;
    const res = await engine.applyRanking("ada", [{ id: qb!.id, level: "p0", reason: "first" }, { id: qa!.id, level: "p2", reason: "then" }, { id: "nope", level: "p0", reason: "" }], req.delegate.version);
    expect(res).toEqual({ applied: 2, ignored: 1 });
    expect((await engine.queue("ada")).items.map((i) => i.artifactId)).toEqual([b.artifact.id, a.artifact.id]);
  });
});

describe("routing", () => {
  test("a plan needs both the product and project manager", async () => {
    const { engine } = await setup();
    const p = await engine.createProposal(person("priya"), { kind: "new_project", title: "Billing v2" });
    const plan = await engine.submitArtifact(builder, p.id, { kind: "plan", title: "Plan", content: md("1. …") });
    expect((await engine.queue("priya")).items).toHaveLength(1);
    expect((await engine.queue("jon")).items).toHaveLength(1);
    expect((await engine.reviewArtifact(person("priya"), plan.id, { verdict: "approve" })).artifact.status).toBe("in_review");
    expect((await engine.queue("priya")).items).toHaveLength(0);
    expect((await engine.reviewArtifact(person("jon"), plan.id, { verdict: "approve" })).artifact.status).toBe("approved");
  });

  test("high-risk designs go engineer first, then product", async () => {
    const { engine } = await setup();
    const p = await engine.createProposal(ada, { kind: "new_project", title: "Search" });
    const design = await engine.submitArtifact(builder, p.id, { kind: "design", title: "Design", content: md("…"), risk: "high" });
    expect(design.review.policyId).toBe("design-high-risk");
    expect((await engine.queue("priya")).items).toHaveLength(0);
    await engine.reviewArtifact(person("linus"), design.id, { verdict: "approve" });
    expect((await engine.queue("ada")).items).toHaveLength(0); // engineers are done
    expect((await engine.queue("priya")).items).toHaveLength(1);
  });

  test("role scopes: a person scoped to other systems is not asked", async () => {
    const { engine } = await setup();
    const linus = await engine.getPerson("linus");
    await engine.updatePerson(ada, "linus", { roles: [{ personaId: "software-engineer", systems: ["billing"] }], rev: linus.rev });
    const p = await engine.createProposal(ada, { kind: "improvement", title: "Search speed", systems: ["search"] });
    await engine.submitArtifact(builder, p.id, { kind: "change", title: "Index", content: md("…") });
    expect((await engine.queue("ada")).items).toHaveLength(1);
    expect((await engine.queue("linus")).items).toHaveLength(0);
  });
});

describe("prioritization delegate", () => {
  test("orders the person's queue when on; deadline order otherwise; reruns only when inputs change", async () => {
    let order: string[] = [];
    const { engine, calls } = await setup({
      prioritization: (prompt) => {
        const ids = [...prompt.matchAll(/"id":"(que_[^"]+)"/g)].map((m) => m[1]!);
        order = [...ids].reverse();
        return { items: [...order.map((id, k) => ({ id, level: k === 0 ? "p0" : "p3", reason: k === 0 ? "newest first" : "later" })), { id: "que_made_up", level: "p0", reason: "?" }] };
      },
    });
    const a = await researchReport(engine);
    const b = await researchReport(engine);
    expect((await engine.queue("ada")).orderedBy).toBe("deadline");
    expect((await engine.queue("ada")).items.map((i) => i.artifactId)).toEqual([a.artifact.id, b.artifact.id]);
    expect(calls.prioritization).toBe(0);

    await engine.updateDelegate(ada, "ada", "prioritization", { enabled: true });
    await engine.idle();
    const q = await engine.queue("ada");
    expect(q.orderedBy).toBe("delegate");
    expect(q.items.map((i) => [i.artifactId, i.priority?.level])).toEqual([
      [b.artifact.id, "p0"],
      [a.artifact.id, "p3"],
    ]);
    const n = calls.prioritization;
    await engine.prioritize("ada");
    expect(calls.prioritization).toBe(n); // nothing changed
  });

  test("sets proposal priority only when allowed, and never over a person's pin", async () => {
    const { engine } = await setup({ prioritization: (prompt) => ({ items: [...prompt.matchAll(/"id":"(prp_[^"]+)"/g)].map((m) => ({ id: m[1], level: "p0", reason: "quarter goal" })) }) });
    const p = await engine.createProposal(ada, { kind: "new_project", title: "Billing v2" });
    await engine.updateDelegate(ada, "ada", "prioritization", { enabled: true });
    await engine.idle();
    expect((await engine.getProposal(p.id)).priority).toBeUndefined();

    await engine.updateDelegate(ada, "ada", "prioritization", { limits: { setProposalPriority: true } });
    await engine.idle();
    expect((await engine.getProposal(p.id)).priority).toMatchObject({ level: "p0", pinned: false, setBy: { type: "delegate", personId: "ada" } });

    await engine.setProposalPriority(person("jon"), p.id, { level: "p3", reason: "waiting on legal" });
    await engine.updateDelegate(ada, "ada", "prioritization", { instructions: "Everything is urgent." });
    await engine.idle();
    expect((await engine.getProposal(p.id)).priority).toMatchObject({ level: "p3", pinned: true });

    await engine.setProposalPriority(person("jon"), p.id, { level: null });
    await engine.idle();
    expect((await engine.getProposal(p.id)).priority).toMatchObject({ level: "p0", pinned: false });
  });
});

describe("SLA", () => {
  test("an overdue change escalates to the people manager, who can then decide alone", async () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const { engine } = await setup({}, { now: () => now });
    const p = await engine.createProposal(ada, { kind: "improvement", title: "Retry logic" });
    const change = await engine.submitArtifact(builder, p.id, { kind: "change", title: "Add retries", content: md("…") });
    now = new Date("2026-12-10T11:00:00Z");
    await engine.sweep();
    expect((await engine.getArtifact(change.id)).review.escalatedTo).toEqual(["people-manager"]);
    expect((await engine.queue("ada")).items).toHaveLength(0);
    expect((await engine.queue("maya")).items[0]).toMatchObject({ group: "escalation:people-manager" });
    const { artifact } = await engine.reviewArtifact(person("maya"), change.id, { verdict: "approve" });
    expect(artifact.resolution).toMatchObject({ via: "human", by: { id: "maya" } });
  });
});

describe("permissions and lifecycle", () => {
  test("agents claim only kinds they handle; a claimed proposal belongs to its agent", async () => {
    const { engine } = await setup();
    const p = await engine.createProposal(ada, { kind: "new_project", title: "X" });
    await expect(engine.claimProposal(researcher, p.id)).rejects.toThrow("does not handle");
    await engine.claimProposal(builder, p.id);
    await expect(engine.submitArtifact(agent("researcher"), p.id, { kind: "plan", title: "t", content: md("") })).rejects.toThrow("claimed by builder");
    await expect(engine.submitArtifact(person("linus"), p.id, { kind: "plan", title: "t", content: md("") })).rejects.toThrow("only the working agent or the proposer");
  });

  test("other people cannot review what is not waiting on them", async () => {
    const { engine } = await setup();
    const { artifact } = await researchReport(engine);
    await expect(engine.reviewArtifact(person("linus"), artifact.id, { verdict: "approve" })).rejects.toThrow("not waiting on you");
  });

  test("drafts, withdrawal, and completion only when nothing is in review", async () => {
    const { engine } = await setup();
    const draft = await engine.createProposal(ada, { kind: "research", title: "Idea", submit: false });
    await expect(engine.claimProposal(researcher, draft.id)).rejects.toThrow("only open proposals");
    await engine.submitProposal(ada, draft.id);
    const art = await engine.submitArtifact(researcher, draft.id, { kind: "report", title: "r", content: md("") });
    await expect(engine.completeProposal(researcher, draft.id)).rejects.toThrow("still in review");
    await engine.withdrawProposal(ada, draft.id, "No longer needed");
    expect((await engine.getArtifact(art.id)).status).toBe("withdrawn");
    expect((await engine.queue("ada")).items).toHaveLength(0);
  });

  test("everything is in the event log", async () => {
    const { engine } = await setup();
    const { artifact } = await researchReport(engine);
    await engine.reviewArtifact(ada, artifact.id, { verdict: "approve" });
    const types = (await engine.events({ subjectId: artifact.id })).map((e) => e.type);
    expect(types).toEqual(["artifact.submitted", "review.recorded", "artifact.approved"]);
  });
});
