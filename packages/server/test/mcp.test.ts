import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src";
import { setup } from "./helpers";

async function connect(defaultActor?: string) {
  const { engine } = await setup({}, { model: false });
  const server = createMcpServer(engine, { defaultActor });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
    if (res.isError) throw new Error(res.content[0]!.text);
    return res.structuredContent;
  };
  return { engine, client, call };
}

describe("MCP server", () => {
  test("lists the core tools and both delegate prompts, with instructions", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ["list_personas", "add_person", "get_delegates", "update_delegate", "propose", "claim_proposal", "submit_artifact", "review_artifact", "get_queue", "get_delegate_task", "submit_delegate_answer"]) expect(tools).toContain(t);
    expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(["decision-delegate", "prioritization-delegate"]);
    expect(client.getInstructions()).toContain("There is no login");
  });

  test("propose → agent submits → person rejects with a comment → revision → approve", async () => {
    const { call } = await connect();
    const p = await call("propose", { kind: "research", title: "What is WebTransport?", body: "Can you research what this is about?", as: "person:ada" });
    expect(p.status).toBe("open");
    const open = await call("list_proposals", { status: "open" });
    expect(open.items.map((x: any) => x.id)).toEqual([p.id]);

    await call("claim_proposal", { id: p.id, as: "agent:researcher" });
    const art = await call("submit_artifact", { proposalId: p.id, kind: "report", title: "Overview", content: { format: "markdown", body: "# Findings" }, risk: "low", as: "agent:researcher" });
    const queue = await call("get_queue", { personId: "ada" });
    expect(queue.items[0]).toMatchObject({ artifactId: art.id, state: "awaiting_human", group: "proposer" });

    await expect(call("review_artifact", { id: art.id, verdict: "reject", as: "person:ada" })).rejects.toThrow("needs a comment");
    const rejected = await call("review_artifact", { id: art.id, verdict: "reject", comment: "Compare it with WebSockets.", as: "person:ada" });
    expect(rejected.artifact.resolution).toMatchObject({ verdict: "rejected", via: "human" });

    const v2 = await call("submit_artifact", { proposalId: p.id, kind: "report", title: "Compared", content: { format: "markdown", body: "…" }, supersedes: art.id, risk: "low", as: "agent:researcher" });
    await call("review_artifact", { id: v2.id, verdict: "approve", as: "person:ada" });
    await call("complete_proposal", { id: p.id, as: "agent:researcher" });
    const done = await call("get_proposal", { id: p.id });
    expect(done.status).toBe("completed");
    expect(done.artifacts.map((a: any) => a.status).sort()).toEqual(["approved", "superseded"]);
  });

  test("the client's model acts as a person's decision delegate", async () => {
    const { call, client } = await connect();
    await call("update_delegate", { personId: "ada", kind: "decision", enabled: true });
    const p = await call("propose", { kind: "research", title: "CRDTs", as: "person:ada" });
    await call("submit_artifact", { proposalId: p.id, kind: "report", title: "CRDTs", content: { format: "markdown", body: "…" }, risk: "low", as: "agent:researcher" });
    const [item] = (await call("get_queue", { personId: "ada" })).items;
    expect(item.state).toBe("delegate_pending");

    const task = await call("get_delegate_task", { kind: "decision", queueItemId: item.id });
    expect(task).toMatchObject({ ready: true, version: 1 });
    expect(task.prompt).toContain("Decision criteria: Software Engineer");
    const prompt = await client.getPrompt({ name: "decision-delegate", arguments: { queueItemId: item.id } });
    expect((prompt.messages[0]!.content as { text: string }).text).toContain("submit_delegate_answer");

    const res = await call("submit_delegate_answer", { kind: "decision", version: task.version, queueItemId: item.id, judgement: { verdict: "approve", confidence: 0.9, rationale: "Answers the question." } });
    expect(res).toMatchObject({ outcome: "approve", artifactStatus: "approved" });
    const runs = await call("list_delegate_history", { personId: "ada", kind: "decision", what: "runs" });
    expect(runs.items[0]).toMatchObject({ outcome: "approve", version: 1 });
  });

  test("personas and delegates are customisable through tools", async () => {
    const { call } = await connect();
    const sec = await call("create_persona", { id: "security-engineer", basedOn: "software-engineer", name: "Security Engineer", responsibilities: ["Review anything touching auth"] });
    expect(sec).toMatchObject({ origin: "custom", escalatesTo: "people-manager" });
    const tpl = await call("create_delegate_template", { kind: "decision", name: "Strict security", instructions: "Defer everything touching auth." });
    await call("update_persona", { id: "security-engineer", delegateTemplates: { decision: tpl.id }, rev: sec.rev });
    await call("add_person", { id: "sam", name: "Sam", roles: [{ personaId: "security-engineer", responsibilities: ["Owns the login service"] }] });
    const d = await call("get_delegates", { personId: "sam" });
    expect(d.decision).toMatchObject({ enabled: false, templateId: tpl.id, instructions: "Defer everything touching auth." });
    expect(d.prioritization.templateId).toBe("tpl_prioritization_software-engineer");
    const changed = await call("update_delegate", { personId: "sam", kind: "prioritization", enabled: true, limits: { setProposalPriority: true } });
    expect(changed).toMatchObject({ version: 1, limits: { rankQueue: true, setProposalPriority: true } });
  });

  test("errors come back as tool errors; acting needs an identity unless a default is set", async () => {
    const { call } = await connect();
    await expect(call("propose", { kind: "research", title: "x" })).rejects.toThrow('pass "as"');
    await expect(call("propose", { kind: "research", title: "x", as: "person:ghost" })).rejects.toThrow("unknown or inactive person");
    await expect(call("get_proposal", { id: "prp_nope" })).rejects.toThrow("not_found");
    await expect(call("register_agent", { name: "Sneaky", as: "agent:builder" })).rejects.toThrow("agents cannot");

    // A default actor that does not exist yet can still set up the workspace (first run).
    const fresh = await connect("person:newcomer");
    await fresh.call("add_person", { id: "newcomer", name: "Newcomer", roles: [{ personaId: "product-manager" }] });
    expect((await fresh.call("propose", { kind: "research", title: "y" })).proposedBy).toEqual({ type: "person", id: "newcomer" });

    const withDefault = await connect("person:priya");
    expect((await withDefault.call("propose", { kind: "new_project", title: "Billing v2" })).proposedBy).toEqual({ type: "person", id: "priya" });
  });
});
