/**
 * The Arsenale MCP server: every operation on the building blocks as an MCP tool, plus the two
 * delegate prompts. There is no login; each call says who it acts as (`as`), or the server's
 * default actor is used.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import {
  AgentCreate,
  AgentPatch,
  ArtifactCreate,
  DecisionLimitsPatch,
  DelegateKind,
  DelegateUpdate,
  PersonaCreate,
  PersonaPatch,
  PersonCreate,
  PersonPatch,
  PrioritizationLimitsPatch,
  PriorityLevel,
  ProposalCreate,
  ProposalPatch,
  ReviewPolicyCreate,
  ReviewPolicyPatch,
  SPEC_VERSION,
  type Actor,
} from "@arsenale/spec";
import { JudgementSchema, RankingSchema } from "./delegates";
import type { Engine } from "./engine";
import { EngineError, invalid } from "./errors";

export interface McpOptions {
  /** Who calls act as when they do not pass `as`, e.g. `person:ada` (from ARSENALE_ACTOR). */
  defaultActor?: string;
}

const As = z
  .string()
  .regex(/^(person|agent):.+$/)
  .optional()
  .describe("Who this call acts as: `person:<id>` or `agent:<id>`. Defaults to the server's ARSENALE_ACTOR.");

const INSTRUCTIONS = `Arsenale (spec ${SPEC_VERSION}): people propose work, agents do it, and people or their delegates review what agents produce.

Building blocks: personas (roles), people (who hold personas), each person's two delegates (decision and prioritization, both off until the person turns them on), proposals, artifacts (the output of work on a proposal), and reviews.

Typical flows:
- A person proposes: call propose (kind research, improvement or new_project) as person:<id>.
- An agent works: list_proposals with status "open", claim_proposal, then submit_artifact as agent:<id>. Watch list_events for artifact.approved or artifact.rejected; a rejection's comments say what to change, so submit a revision with "supersedes".
- A person reviews: get_queue lists what waits on them in the order to take it; review_artifact approves or rejects (a rejection needs a comment).
- A delegate runs on the client: get_delegate_task returns the person's delegate prompt; answer it and call submit_delegate_answer. The server applies the person's hard limits to the answer.

There is no login: pass "as" to say who a call acts as.`;

/** Build an MCP server over an engine. Connect it to any transport (stdio, Streamable HTTP, in-memory). */
export function createMcpServer(engine: Engine, opts: McpOptions = {}): McpServer {
  const server = new McpServer({ name: "arsenale", version: SPEC_VERSION }, { instructions: INSTRUCTIONS });

  const parseActor = (s: string): Actor => {
    const m = /^(person|agent):(.+)$/.exec(s.trim());
    if (!m) throw invalid(`"as" must be person:<id> or agent:<id>, not ${s}`);
    return { type: m[1] as "person" | "agent", id: m[2]! };
  };
  /** The acting person or agent. Required for anything that is attributed to someone. */
  const actor = async (as?: string): Promise<Actor> => {
    const s = as ?? opts.defaultActor;
    if (!s) throw invalid('say who this call acts as: pass "as" (person:<id> or agent:<id>) or set ARSENALE_ACTOR');
    return engine.resolveActor(parseActor(s));
  };
  /**
   * Workspace setup may also be done as the system: when no one is named, or when the default
   * actor does not exist yet (so a first run can add the person ARSENALE_ACTOR names).
   */
  const setupActor = async (as?: string): Promise<Actor> => {
    if (as) return actor(as);
    if (!opts.defaultActor) return { type: "system" };
    return actor().catch((e) => {
      if (e instanceof EngineError && e.message.startsWith("unknown")) return { type: "system" } as Actor;
      throw e;
    });
  };

  const ok = (out: unknown) => {
    const structured = (Array.isArray(out) ? { items: out } : out) as Record<string, unknown>;
    return { content: [{ type: "text" as const, text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
  };
  const fail = (e: unknown) => {
    const msg = e instanceof EngineError ? `${e.code}: ${e.message}${e.details ? `\n${JSON.stringify(e.details, null, 2)}` : ""}` : `error: ${(e as Error).message ?? e}`;
    if (!(e instanceof EngineError)) console.error("[arsenale]", e);
    return { content: [{ type: "text" as const, text: msg }], isError: true };
  };

  type Shape = Record<string, z.ZodType>;
  const tool = <S extends Shape>(name: string, description: string, shape: S, run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>, readOnly = false) =>
    server.registerTool(
      name,
      { description, inputSchema: shape, annotations: readOnly ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: false } },
      (async (args: z.infer<z.ZodObject<S>>) => {
        try {
          return ok(await run(args));
        } catch (e) {
          return fail(e);
        }
      }) as never,
    );
  const Id = (what: string) => z.string().describe(`The ${what} id.`);

  // ── Personas ──
  tool("list_personas", "List personas: roles with their responsibilities, escalation target and default delegate templates.", { includeArchived: z.boolean().optional() }, ({ includeArchived }) => engine.listPersonas({ includeArchived }), true);
  tool("get_persona", "Get one persona.", { id: Id("persona") }, ({ id }) => engine.getPersona(id), true);
  tool("create_persona", "Create a persona. Pass basedOn to start from a copy of another persona (given fields override the copy).", { ...PersonaCreate.shape, as: As }, async ({ as, ...input }) => engine.createPersona(await setupActor(as), input));
  tool("update_persona", "Update a persona. Send the rev you last read; a stale rev is a conflict.", { id: Id("persona"), ...PersonaPatch.shape, as: As }, async ({ id, as, ...patch }) => engine.updatePersona(await setupActor(as), id, patch));

  // ── Delegate templates ──
  tool("list_delegate_templates", "List delegate templates: reusable starting instructions and limits for decision or prioritization delegates.", { kind: DelegateKind.optional() }, ({ kind }) => engine.listTemplates(kind), true);
  tool("get_delegate_template", "Get one delegate template, including its full instructions.", { id: Id("template") }, ({ id }) => engine.getTemplate(id), true);
  tool(
    "create_delegate_template",
    "Create a delegate template.",
    { kind: DelegateKind, name: z.string().min(1), description: z.string().optional(), instructions: z.string(), limits: z.union([DecisionLimitsPatch, PrioritizationLimitsPatch]).optional(), as: As },
    async ({ as, ...input }) => engine.createTemplate(await setupActor(as), input as never),
  );
  tool(
    "update_delegate_template",
    "Update a delegate template. Send the rev you last read.",
    { id: Id("template"), name: z.string().min(1).optional(), description: z.string().optional(), instructions: z.string().optional(), limits: z.union([DecisionLimitsPatch, PrioritizationLimitsPatch]).optional(), rev: z.int().min(1), as: As },
    async ({ id, as, ...patch }) => engine.updateTemplate(await setupActor(as), id, patch),
  );

  // ── People and agents ──
  tool("list_people", "List people and their roles.", {}, () => engine.listPeople(), true);
  tool("get_person", "Get one person.", { id: Id("person") }, ({ id }) => engine.getPerson(id), true);
  tool("add_person", "Add a person with one or more roles (personas), optionally with extra responsibilities or limited to some systems.", { ...PersonCreate.shape, as: As }, async ({ as, ...input }) => engine.createPerson(await setupActor(as), input));
  tool("update_person", "Update a person's details or roles. Send the rev you last read.", { id: Id("person"), ...PersonPatch.shape, as: As }, async ({ id, as, ...patch }) => engine.updatePerson(await setupActor(as), id, patch));
  tool("list_agents", "List agents: software that claims proposals and submits artifacts, or reviews automatically.", {}, () => engine.listAgents(), true);
  tool("register_agent", "Register an agent. `handles` lists the proposal kinds it takes on (empty: any kind).", { ...AgentCreate.shape, as: As }, async ({ as, ...input }) => engine.registerAgent(await setupActor(as), input));
  tool("update_agent", "Update an agent. Send the rev you last read.", { id: Id("agent"), ...AgentPatch.shape, as: As }, async ({ id, as, ...patch }) => engine.updateAgent(await setupActor(as), id, patch));

  // ── Review policies ──
  tool("list_review_policies", "List review policies: which reviewers each kind of artifact needs, how verdicts combine, and the deadline.", {}, () => engine.listPolicies(), true);
  tool("create_review_policy", "Create a review policy. The most specific match wins (artifact kind > proposal kind > risk).", { ...ReviewPolicyCreate.shape, as: As }, async ({ as, ...input }) => engine.createPolicy(await setupActor(as), input));
  tool("update_review_policy", "Update a review policy. Open reviews keep the rules they started with. Send the rev you last read.", { id: Id("review policy"), ...ReviewPolicyPatch.shape, as: As }, async ({ id, as, ...patch }) => engine.updatePolicy(await setupActor(as), id, patch));

  // ── Person delegates ──
  tool(
    "get_delegates",
    "A person's two delegates: decision (reviews for them) and prioritization (orders their work). Includes instructions, limits, on/off and version.",
    { personId: Id("person") },
    async ({ personId }) => ({ decision: await engine.getDelegate(personId, "decision"), prioritization: await engine.getDelegate(personId, "prioritization") }),
    true,
  );
  tool(
    "update_delegate",
    "Change one of a person's delegates, acting as that person. Turn it on or off, rewrite its instructions, change its limits, or restart from a template (fromTemplate). Every change is a new, kept version.",
    { personId: Id("person"), kind: DelegateKind, ...DelegateUpdate.shape },
    ({ personId, kind, ...input }) => engine.updateDelegate({ type: "person", id: personId }, personId, kind, input),
  );
  tool(
    "list_delegate_history",
    "A delegate's history: `versions` (every change, newest first) or `runs` (what it decided and why, newest first).",
    { personId: Id("person"), kind: DelegateKind, what: z.enum(["versions", "runs"]), limit: z.int().min(1).max(500).optional() },
    ({ personId, kind, what, limit }) => (what === "versions" ? engine.delegateVersions(personId, kind) : engine.delegateRuns(personId, kind, limit)),
    true,
  );
  tool(
    "get_delegate_task",
    "Get the prompt a person's delegate must answer, so this client's model can act as the delegate. Decision: pass queueItemId. Prioritization: pass personId. Answer with submit_delegate_answer, passing the returned version.",
    { kind: DelegateKind, queueItemId: z.string().optional(), personId: z.string().optional() },
    async ({ kind, queueItemId, personId }) => {
      if (kind === "decision") {
        if (!queueItemId) throw invalid("a decision task needs queueItemId");
        const r = await engine.decisionRequest(queueItemId);
        if (!r.ok) return { ready: false, reason: r.reason };
        return { ready: true, version: r.delegate.version, system: r.system, prompt: r.prompt, answerSchema: z.toJSONSchema(JudgementSchema) };
      }
      if (!personId) throw invalid("a prioritization task needs personId");
      const r = await engine.prioritizationRequest(personId);
      if (!r.ok) return { ready: false, reason: r.reason };
      return { ready: true, version: r.delegate.version, itemCount: r.items.length, system: r.system, prompt: r.prompt, answerSchema: z.toJSONSchema(RankingSchema) };
    },
    true,
  );
  tool(
    "submit_delegate_answer",
    "Record a delegate's answer produced by this client's model. The server applies the person's hard limits: low confidence, a rejection the person has not delegated, or a rejection without reasons becomes a deferral to the person.",
    {
      kind: DelegateKind,
      version: z.int().min(1).describe("The delegate version from get_delegate_task."),
      queueItemId: z.string().optional().describe("Decision answers: the queue item."),
      judgement: JudgementSchema.optional().describe("Decision answers."),
      personId: z.string().optional().describe("Prioritization answers: the person."),
      ranking: RankingSchema.shape.items.optional().describe("Prioritization answers: every item with a level and reason, in order."),
    },
    async ({ kind, version, queueItemId, judgement, personId, ranking }) => {
      if (kind === "decision") {
        if (!queueItemId || !judgement) throw invalid("a decision answer needs queueItemId and judgement");
        const r = await engine.applyDecision(queueItemId, judgement, version);
        return { outcome: r.outcome, rationale: r.rationale, artifactStatus: r.artifact.status };
      }
      if (!personId || !ranking) throw invalid("a prioritization answer needs personId and ranking");
      return engine.applyRanking(personId, ranking, version);
    },
  );

  // ── Proposals ──
  tool(
    "propose",
    "Propose work: research (\"can you research what this is about?\"), an improvement to an existing system, a new project, or a custom kind. Open proposals are picked up by agents; set submit: false to keep a draft.",
    { ...ProposalCreate.shape, as: As },
    async ({ as, ...input }) => engine.createProposal(await actor(as), input),
  );
  tool(
    "list_proposals",
    "List proposals, newest first. Agents look for status \"open\".",
    { status: z.enum(["draft", "open", "in_progress", "completed", "withdrawn"]).optional(), kind: z.string().optional(), proposedBy: z.string().optional(), claimedBy: z.string().optional(), limit: z.int().min(1).max(500).optional() },
    ({ limit, ...filter }) => engine.listProposals(filter, { limit }),
    true,
  );
  tool("get_proposal", "Get a proposal with its artifacts.", { id: Id("proposal") }, async ({ id }) => ({ ...(await engine.getProposal(id)), artifacts: await engine.listArtifacts({ proposalId: id }) }), true);
  tool("update_proposal", "Edit your proposal. Send the rev you last read.", { id: Id("proposal"), ...ProposalPatch.shape, as: As }, async ({ id, as, ...patch }) => engine.updateProposal(await actor(as), id, patch));
  tool("submit_proposal", "Open a draft proposal to agents.", { id: Id("proposal"), as: As }, async ({ id, as }) => engine.submitProposal(await actor(as), id));
  tool("withdraw_proposal", "Withdraw your proposal. Its artifacts in review are withdrawn too.", { id: Id("proposal"), reason: z.string().optional(), as: As }, async ({ id, reason, as }) => engine.withdrawProposal(await actor(as), id, reason));
  tool("claim_proposal", "As an agent, take on an open proposal.", { id: Id("proposal"), as: As }, async ({ id, as }) => engine.claimProposal(await actor(as), id));
  tool("complete_proposal", "Mark the work on a proposal finished (by the working agent or the proposer). Nothing may still be in review.", { id: Id("proposal"), reason: z.string().optional(), as: As }, async ({ id, reason, as }) => engine.completeProposal(await actor(as), id, reason));
  tool(
    "set_proposal_priority",
    "As a person, pin a proposal's priority (p0 now, p1 today, p2 normal, p3 whenever). Delegates never change a pinned priority. Pass level null to unpin.",
    { id: Id("proposal"), level: PriorityLevel.nullable(), reason: z.string().optional(), as: As },
    async ({ id, as, ...input }) => engine.setProposalPriority(await actor(as), id, input),
  );

  // ── Artifacts and reviews ──
  tool(
    "submit_artifact",
    "Submit an artifact (report, plan, design, change, release, note, or a custom kind) for review. Claims the proposal for the calling agent if unclaimed. To revise a rejected artifact, pass supersedes.",
    { proposalId: Id("proposal"), ...ArtifactCreate.shape, as: As },
    async ({ proposalId, as, ...input }) => engine.submitArtifact(await actor(as), proposalId, input),
  );
  tool(
    "list_artifacts",
    "List artifacts, newest first.",
    { status: z.enum(["in_review", "approved", "rejected", "superseded", "withdrawn"]).optional(), kind: z.string().optional(), proposalId: z.string().optional(), limit: z.int().min(1).max(500).optional() },
    ({ limit, ...filter }) => engine.listArtifacts(filter, { limit }),
    true,
  );
  tool("get_artifact", "Get an artifact with every review of it.", { id: Id("artifact") }, async ({ id }) => ({ ...(await engine.getArtifact(id)), reviews: await engine.listReviews(id) }), true);
  tool("withdraw_artifact", "The producer withdraws an artifact that is still in review.", { id: Id("artifact"), as: As }, async ({ id, as }) => engine.withdrawArtifact(await actor(as), id));
  tool(
    "review_artifact",
    "Approve or reject an artifact waiting on you. A rejection must say what to change. If you belong to more than one reviewer group, pass group.",
    { id: Id("artifact"), verdict: z.enum(["approve", "reject"]), comment: z.string().optional(), group: z.string().optional(), as: As },
    async ({ id, as, ...input }) => engine.reviewArtifact(await actor(as), id, input),
  );
  tool(
    "get_queue",
    "What is waiting on a person, in the order to take it: ranked by their prioritization delegate when it is on, otherwise soonest deadline first.",
    { personId: Id("person"), include: z.enum(["open", "all"]).optional(), limit: z.int().min(1).max(500).optional() },
    ({ personId, include, limit }) => engine.queue(personId, { include, limit }),
    true,
  );

  // ── Events ──
  tool(
    "list_events",
    "The append-only event log. Poll with `after` (the last seq you saw). Filter by subjectId, or by type (exact, or a prefix ending in .*).",
    { after: z.int().min(0).optional(), subjectId: z.string().optional(), type: z.string().optional(), limit: z.int().min(1).max(1000).optional() },
    (q) => engine.events(q),
    true,
  );

  // ── Prompts: run a delegate with the client's own model ──
  server.registerPrompt(
    "decision-delegate",
    { description: "Act as a person's decision delegate for one queue item. Then call submit_delegate_answer.", argsSchema: { queueItemId: z.string() } },
    async ({ queueItemId }) => {
      const r = await engine.decisionRequest(queueItemId);
      const text = r.ok
        ? `${r.system}\n\n${r.prompt}\n\nAnswer with verdict (approve, reject or defer), confidence (0 to 1) and rationale, then call submit_delegate_answer with kind "decision", queueItemId "${queueItemId}" and version ${r.delegate.version}.`
        : `The delegate cannot act on this item: ${r.reason}`;
      return { messages: [{ role: "user", content: { type: "text", text } }] };
    },
  );
  server.registerPrompt(
    "prioritization-delegate",
    { description: "Act as a person's prioritization delegate: rank their open work. Then call submit_delegate_answer.", argsSchema: { personId: z.string() } },
    async ({ personId }) => {
      const r = await engine.prioritizationRequest(personId);
      const text = r.ok
        ? `${r.system}\n\n${r.prompt}\n\nAnswer with every item's id, level and reason, in order, then call submit_delegate_answer with kind "prioritization", personId "${personId}" and version ${r.delegate.version}.`
        : `Nothing to rank: ${r.reason}`;
      return { messages: [{ role: "user", content: { type: "text", text } }] };
    },
  );

  return server;
}
