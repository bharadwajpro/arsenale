import { createHash } from "node:crypto";
import type { z } from "zod/v4";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  Agent,
  applyGuardrails,
  awaitingGroups,
  decisionIneligible,
  DecisionLimits,
  DelegateTemplate,
  eligible,
  escalationTargets,
  evaluate,
  Person,
  Persona,
  PersonDelegate,
  PrioritizationLimits,
  PRIORITY_LEVELS,
  priorityRank,
  Proposal,
  ReviewPolicy,
  reviewerIdentity,
  selectPolicy,
  splitKey,
  timeout,
  viaOf,
  type Actor,
  type AgentCreate,
  type AgentPatch,
  Artifact,
  type ArtifactCreate,
  type DecisionDelegate,
  type DelegateKind,
  type DelegateTemplateCreate,
  type DelegateTemplatePatch,
  type DelegateRun,
  type DelegateUpdate,
  type DelegateVersion,
  type Judgement,
  type Event,
  type PersonaCreate,
  type PersonaPatch,
  type PersonCreate,
  type PersonPatch,
  type PrioritizationDelegate,
  type PriorityInput,
  type ProposalCreate,
  type ProposalPatch,
  type QueueEntry,
  type QueueItem,
  type Review,
  type ReviewCreate,
  type ReviewPolicyCreate,
  type ReviewPolicyPatch,
} from "@arsenale/spec";
import { DECISION_SYSTEM, decisionPrompt, JudgementSchema, PRIORITIZATION_SYSTEM, prioritizationPrompt, RankingSchema, type RankItem } from "./delegates";
import { conflict, EngineError, forbidden, invalid, notFound } from "./errors";
import { newId } from "./ids";
import type { Providers } from "./providers";
import type { Collection, Doc, Storage } from "./storage/types";

type Stamped = { createdAt: string; updatedAt: string; rev: number };
type RankingRecord = { id: string; personId: string; version: number; fingerprint: string; at: string; rev: number };
type Ranking = z.infer<typeof RankingSchema>;

const OPEN_QUEUE: QueueItem["state"][] = ["delegate_pending", "awaiting_human"];
const SYSTEM: Actor = { type: "system" };

export interface EngineOptions {
  storage: Storage;
  /** Models the server uses to run delegates itself. Without any, delegates are run by MCP clients. */
  providers?: Providers;
  /** Clock, for tests. */
  now?: () => Date;
  /** Called when background work (delegate runs) fails unexpectedly. */
  onBackgroundError?: (label: string, error: unknown) => void;
}

/**
 * The Arsenale engine: the domain rules behind the API. Every public method takes the acting
 * `Actor` first and enforces who may do what. All writes happen inside a storage transaction;
 * delegate runs happen in the background after the transaction that triggered them commits.
 */
export class Engine {
  readonly storage: Storage;
  readonly providers?: Providers;
  private now: () => Date;
  private onBackgroundError: (label: string, error: unknown) => void;
  private pending = new Set<Promise<unknown>>();
  private ranking = new Map<string, boolean>();
  private txCtx = new AsyncLocalStorage<{ after: (() => void)[] }>();

  private personas: Collection<Persona>;
  private templates: Collection<DelegateTemplate>;
  private people: Collection<Person>;
  private delegates: Collection<PersonDelegate>;
  private versions: Collection<DelegateVersion>;
  private runs: Collection<DelegateRun>;
  private agents: Collection<Agent>;
  private policies: Collection<ReviewPolicy>;
  private proposals: Collection<Proposal>;
  private artifacts: Collection<Artifact>;
  private reviews: Collection<Review>;
  private queueItems: Collection<QueueItem>;
  private rankings: Collection<RankingRecord>;

  constructor(opts: EngineOptions) {
    this.storage = opts.storage;
    this.providers = opts.providers;
    this.now = opts.now ?? (() => new Date());
    this.onBackgroundError = opts.onBackgroundError ?? ((label, e) => console.error(`[arsenale] ${label} failed:`, e));
    const c = <T extends Doc>(n: Parameters<Storage["collection"]>[0]) => this.storage.collection<T>(n);
    this.personas = c("personas");
    this.templates = c("delegate_templates");
    this.people = c("people");
    this.delegates = c("delegates");
    this.versions = c("delegate_versions");
    this.runs = c("delegate_runs");
    this.agents = c("agents");
    this.policies = c("policies");
    this.proposals = c("proposals");
    this.artifacts = c("artifacts");
    this.reviews = c("reviews");
    this.queueItems = c("queue");
    this.rankings = c("rankings");
  }

  // ── Plumbing ───────────────────────────────────────────────────────────────

  private iso = () => this.now().toISOString();

  private stamp<T>(doc: T): T & Stamped {
    const at = this.iso();
    return { ...doc, createdAt: at, updatedAt: at, rev: 1 };
  }

  /** Write the next revision of a record, failing if someone else wrote it first. */
  private async save<T extends Doc & Stamped>(col: Collection<T>, cur: T, next: T): Promise<T> {
    const doc = { ...next, updatedAt: this.iso(), rev: cur.rev + 1 };
    return col.update(doc, cur.rev);
  }

  /** Run `fn` in one transaction; `later` work runs only after it commits. */
  private async tx<R>(fn: () => Promise<R>): Promise<R> {
    const outer = this.txCtx.getStore();
    if (outer) return fn();
    const ctx = { after: [] as (() => void)[] };
    const result = await this.storage.transaction(() => this.txCtx.run(ctx, fn));
    for (const f of ctx.after) f();
    return result;
  }

  private later(label: string, work: () => Promise<unknown>) {
    const run = () => this.background(label, work);
    const ctx = this.txCtx.getStore();
    if (ctx) ctx.after.push(run);
    else run();
  }

  /** Start work without waiting for it. Requests never wait on a model. */
  background(label: string, work: () => Promise<unknown>) {
    const p = work()
      .catch((e) => this.onBackgroundError(label, e))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** Resolves when all background work has finished. For tests and scripts. */
  async idle() {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  private emit(actor: Actor, type: string, subject: { type: string; id: string }, data: Record<string, unknown> = {}) {
    return this.storage.events.append({ at: this.iso(), type, actor, subject, data });
  }

  private async must<T extends Doc>(col: Collection<T>, what: string, id: string): Promise<T> {
    const doc = await col.get(id);
    if (!doc) throw notFound(what, id);
    return doc;
  }

  private parse<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: unknown } }, value: unknown): T {
    const r = schema.safeParse(value);
    if (!r.success) throw invalid("invalid record", (r.error as { issues?: unknown }).issues);
    return r.data;
  }

  // ── Actors ─────────────────────────────────────────────────────────────────

  /** Check that an actor names a person or agent that exists and is active. (Arsenale has no login: callers say who they act as.) */
  async resolveActor(actor: Actor): Promise<Actor> {
    if (actor.type === "person") {
      const p = await this.people.get(actor.id);
      if (!p?.active) throw invalid(`unknown or inactive person ${actor.id}`);
    } else if (actor.type === "agent") {
      const a = await this.agents.get(actor.id);
      if (!a?.active) throw invalid(`unknown or inactive agent ${actor.id}`);
    }
    return actor;
  }

  /** Workspace setup (personas, templates, people, agents, policies) is done by people or the system, never by agents. */
  private requireNotAgent(actor: Actor) {
    if (actor.type === "agent" || actor.type === "delegate") throw forbidden("agents cannot change workspace setup");
  }

  private requirePerson(actor: Actor): asserts actor is Extract<Actor, { type: "person" }> {
    if (actor.type !== "person") throw forbidden("only people can do this");
  }

  // ── Personas ───────────────────────────────────────────────────────────────

  listPersonas(opts: { includeArchived?: boolean } = {}) {
    return this.personas.list(opts.includeArchived ? {} : { archived: false });
  }
  getPersona = (id: string) => this.must(this.personas, "persona", id);

  async createPersona(actor: Actor, input: PersonaCreate, origin: "builtin" | "custom" = "custom"): Promise<Persona> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      if (await this.personas.get(input.id)) throw conflict(`persona ${input.id} already exists`);
      const base = input.basedOn ? await this.getPersona(input.basedOn) : undefined;
      const p = this.parse(Persona, {
        id: input.id,
        name: input.name ?? (base ? `${base.name} (custom)` : undefined),
        description: input.description ?? base?.description,
        responsibilities: input.responsibilities ?? base?.responsibilities,
        escalatesTo: input.escalatesTo !== undefined ? input.escalatesTo : (base?.escalatesTo ?? null),
        delegateTemplates: input.delegateTemplates ?? base?.delegateTemplates,
        origin,
        basedOn: input.basedOn,
        archived: false,
        ...this.stamp({}),
      });
      await this.checkPersonaRefs(p);
      await this.personas.insert(p);
      await this.emit(actor, "persona.created", { type: "persona", id: p.id }, { name: p.name, basedOn: p.basedOn });
      return p;
    });
  }

  async updatePersona(actor: Actor, id: string, patch: PersonaPatch): Promise<Persona> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const cur = await this.getPersona(id);
      if (cur.rev !== patch.rev) throw conflict(`persona ${id} has changed (rev ${cur.rev}); read it again`);
      const { rev: _rev, ...fields } = patch;
      // Templates are merged per kind, so changing one kind keeps the other.
      const delegateTemplates = fields.delegateTemplates ? { ...cur.delegateTemplates, ...fields.delegateTemplates } : cur.delegateTemplates;
      const next = this.parse(Persona, { ...cur, ...fields, delegateTemplates });
      await this.checkPersonaRefs(next);
      const saved = await this.save(this.personas, cur, next);
      await this.emit(actor, "persona.updated", { type: "persona", id }, { fields: Object.keys(fields) });
      return saved;
    });
  }

  private async checkPersonaRefs(p: Persona) {
    for (const [kind, tid] of Object.entries(p.delegateTemplates)) {
      if (!tid) continue;
      const t = await this.templates.get(tid);
      if (!t) throw invalid(`unknown delegate template ${tid}`);
      if (t.kind !== kind) throw invalid(`template ${tid} is a ${t.kind} template, not ${kind}`);
    }
    if (!p.escalatesTo) return;
    if (p.escalatesTo === p.id) throw invalid("a persona cannot escalate to itself");
    const seen = new Set([p.id]);
    for (let cur: string | null = p.escalatesTo; cur; ) {
      if (seen.has(cur)) throw invalid("escalation chain would loop");
      seen.add(cur);
      const next: Persona | undefined = await this.personas.get(cur);
      if (!next) throw invalid(`unknown persona ${cur}`);
      cur = next.escalatesTo;
    }
  }

  // ── Delegate templates ─────────────────────────────────────────────────────

  listTemplates(kind?: DelegateKind) {
    return this.templates.list(kind ? { kind } : {});
  }
  getTemplate = (id: string) => this.must(this.templates, "delegate template", id);

  async createTemplate(actor: Actor, input: DelegateTemplateCreate & { id?: string }, origin: "builtin" | "custom" = "custom"): Promise<DelegateTemplate> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const t = this.parse(DelegateTemplate, {
        ...input,
        id: input.id ?? newId("tpl"),
        description: input.description ?? "",
        limits: (input.kind === "decision" ? DecisionLimits : PrioritizationLimits).parse(input.limits ?? {}),
        origin,
        ...this.stamp({}),
      });
      await this.templates.insert(t);
      await this.emit(actor, "delegate_template.created", { type: "delegate_template", id: t.id }, { kind: t.kind, name: t.name });
      return t;
    });
  }

  async updateTemplate(actor: Actor, id: string, patch: DelegateTemplatePatch): Promise<DelegateTemplate> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const cur = await this.getTemplate(id);
      if (cur.rev !== patch.rev) throw conflict(`template ${id} has changed (rev ${cur.rev}); read it again`);
      const limits = patch.limits ? this.mergeLimits(cur.kind, cur.limits, patch.limits) : cur.limits;
      const next = this.parse(DelegateTemplate, { ...cur, ...pick(patch, ["name", "description", "instructions"]), limits });
      const saved = await this.save(this.templates, cur, next);
      await this.emit(actor, "delegate_template.updated", { type: "delegate_template", id }, {});
      return saved;
    });
  }

  private mergeLimits(kind: DelegateKind, cur: object, patch: object) {
    const schema = kind === "decision" ? DecisionLimits.strict() : PrioritizationLimits.strict();
    const r = schema.safeParse({ ...cur, ...patch });
    if (!r.success) throw invalid(`limits do not fit a ${kind} delegate`, r.error.issues);
    return r.data;
  }

  // ── People and agents ──────────────────────────────────────────────────────

  listPeople = () => this.people.list();
  getPerson = (id: string) => this.must(this.people, "person", id);

  /** Creating people needs a person, except the very first one (bootstrap). */
  async createPerson(actor: Actor, input: PersonCreate): Promise<Person> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      await this.checkRoles(input.roles);
      const p = this.parse(Person, { ...input, id: input.id ?? newId("per"), externalIds: input.externalIds ?? {}, active: true, ...this.stamp({}) });
      await this.people.insert(p);
      await this.emit(actor, "person.created", { type: "person", id: p.id }, { name: p.name, roles: p.roles.map((r) => r.personaId) });
      return p;
    });
  }

  async updatePerson(actor: Actor, id: string, patch: PersonPatch): Promise<Person> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const cur = await this.getPerson(id);
      if (cur.rev !== patch.rev) throw conflict(`person ${id} has changed (rev ${cur.rev}); read it again`);
      if (patch.roles) await this.checkRoles(patch.roles);
      const { rev: _rev, ...fields } = patch;
      const saved = await this.save(this.people, cur, this.parse(Person, { ...cur, ...fields }));
      await this.emit(actor, "person.updated", { type: "person", id }, { fields: Object.keys(fields) });
      // Roles decide who reviews what: bring open reviews up to date.
      if (patch.roles || patch.active !== undefined) for (const a of await this.artifacts.list({ status: "in_review" })) await this.syncReview(a);
      return saved;
    });
  }

  private async checkRoles(roles: { personaId: string }[]) {
    for (const r of roles) {
      const p = await this.personas.get(r.personaId);
      if (!p || p.archived) throw invalid(`unknown or archived persona ${r.personaId}`);
    }
  }

  listAgents = () => this.agents.list();
  getAgent = (id: string) => this.must(this.agents, "agent", id);

  async registerAgent(actor: Actor, input: AgentCreate): Promise<Agent> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const a = this.parse(Agent, { ...input, id: input.id ?? newId("agt"), description: input.description ?? "", handles: input.handles ?? [], active: true, ...this.stamp({}) });
      await this.agents.insert(a);
      await this.emit(actor, "agent.registered", { type: "agent", id: a.id }, { name: a.name, handles: a.handles });
      return a;
    });
  }

  async updateAgent(actor: Actor, id: string, patch: AgentPatch): Promise<Agent> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const cur = await this.getAgent(id);
      if (cur.rev !== patch.rev) throw conflict(`agent ${id} has changed (rev ${cur.rev}); read it again`);
      const { rev: _rev, ...fields } = patch;
      const saved = await this.save(this.agents, cur, this.parse(Agent, { ...cur, ...fields }));
      await this.emit(actor, "agent.updated", { type: "agent", id }, { fields: Object.keys(fields) });
      return saved;
    });
  }

  // ── Person delegates ───────────────────────────────────────────────────────

  static delegateId = (personId: string, kind: DelegateKind) => `dlg_${kind}_${personId}`;

  /** A person's delegate of one kind. Until they change it: off, version 0, from their first persona's template. */
  async getDelegate(personId: string, kind: "decision"): Promise<DecisionDelegate>;
  async getDelegate(personId: string, kind: "prioritization"): Promise<PrioritizationDelegate>;
  async getDelegate(personId: string, kind: DelegateKind): Promise<PersonDelegate>;
  async getDelegate(personId: string, kind: DelegateKind): Promise<PersonDelegate> {
    const stored = await this.delegates.get(Engine.delegateId(personId, kind));
    if (stored) return stored;
    const person = await this.getPerson(personId);
    let template: DelegateTemplate | undefined;
    for (const r of person.roles) {
      const tid = (await this.personas.get(r.personaId))?.delegateTemplates[kind];
      if (tid && (template = await this.templates.get(tid))) break;
    }
    const at = person.createdAt;
    return this.parse(PersonDelegate, {
      id: Engine.delegateId(personId, kind),
      personId,
      kind,
      enabled: false,
      instructions: template?.instructions ?? "",
      limits: template?.limits ?? (kind === "decision" ? DecisionLimits : PrioritizationLimits).parse({}),
      version: 0,
      templateId: template?.id,
      createdAt: at,
      updatedAt: at,
      rev: 1,
    });
  }

  /** Only the person can change their own delegates. Every change is a new, kept version. */
  async updateDelegate(actor: Actor, personId: string, kind: DelegateKind, input: DelegateUpdate): Promise<PersonDelegate> {
    if (actor.type !== "person" || actor.id !== personId) throw forbidden("only the person can change their own delegates");
    const saved = await this.tx(async () => {
      const cur = await this.getDelegate(personId, kind);
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version) {
        throw conflict(`delegate is at version ${cur.version}, not ${input.expectedVersion}; read it again`);
      }
      let instructions = cur.instructions;
      let limits: object = cur.limits;
      let templateId = cur.templateId;
      if (input.fromTemplate) {
        const t = await this.getTemplate(input.fromTemplate);
        if (t.kind !== kind) throw invalid(`template ${t.id} is for ${t.kind} delegates`);
        instructions = t.instructions;
        limits = t.limits;
        templateId = t.id;
      }
      if (input.instructions !== undefined) instructions = input.instructions;
      if (input.limits) limits = this.mergeLimits(kind, limits, input.limits);
      if (input.provider) {
        if (!this.providers) throw invalid("this server has no model providers configured");
        this.providers.get(input.provider.id); // throws if unknown
      }
      const next = this.parse(PersonDelegate, {
        ...cur,
        enabled: input.enabled ?? cur.enabled,
        instructions,
        limits,
        templateId,
        provider: input.provider === null ? undefined : (input.provider ?? cur.provider),
        version: cur.version + 1,
      });
      const doc =
        cur.version === 0 ? await this.delegates.insert({ ...next, ...this.stamp({}) }) : await this.save(this.delegates, cur, next);
      const sha256 = createHash("sha256").update(doc.instructions).digest("hex");
      await this.versions.insert({
        id: `${doc.id}_v${doc.version}`,
        delegateId: doc.id,
        personId,
        kind,
        version: doc.version,
        enabled: doc.enabled,
        instructions: doc.instructions,
        limits: doc.limits,
        sha256,
        changedBy: actor,
        at: this.iso(),
      });
      await this.emit(actor, "delegate.updated", { type: "delegate", id: doc.id }, { personId, kind, version: doc.version, enabled: doc.enabled, sha256 });
      return doc;
    });
    if (saved.enabled) {
      if (kind === "decision") {
        // New rules may settle reviews it deferred earlier.
        for (const item of await this.openQueue(personId)) this.later(`decision ${item.id}`, () => this.runDecisionDelegate(item.id));
      } else this.later(`prioritize ${personId}`, () => this.prioritize(personId));
    }
    return saved;
  }

  async delegateVersions(personId: string, kind: DelegateKind) {
    return (await this.versions.list({ delegateId: Engine.delegateId(personId, kind) })).sort((a, b) => b.version - a.version);
  }

  delegateRuns(personId: string, kind?: DelegateKind, limit = 100) {
    return this.runs.list(kind ? { personId, kind } : { personId }, { desc: true, limit });
  }

  private async recordRun(d: PersonDelegate, subject: DelegateRun["subject"], outcome: DelegateRun["outcome"], rationale = "", confidence?: number) {
    const run: DelegateRun = { id: newId("run"), delegateId: d.id, personId: d.personId, kind: d.kind, version: d.version, subject, outcome, rationale, confidence, at: this.iso() };
    await this.runs.insert(run);
    await this.emit(this.delegateActor(d), `delegate.${outcome}`, subject, { rationale, confidence, version: d.version });
    return run;
  }

  private delegateActor(d: PersonDelegate): Actor {
    return { type: "delegate", id: d.id, personId: d.personId, kind: d.kind, version: Math.max(d.version, 1) };
  }

  // ── Review policies ────────────────────────────────────────────────────────

  listPolicies = () => this.policies.list();
  getPolicy = (id: string) => this.must(this.policies, "review policy", id);

  async createPolicy(actor: Actor, input: ReviewPolicyCreate): Promise<ReviewPolicy> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      if (await this.policies.get(input.id)) throw conflict(`review policy ${input.id} already exists`);
      const p = this.parse(ReviewPolicy, { ...input, ...this.stamp({}) });
      await this.checkPolicy(p);
      await this.policies.insert(p);
      await this.emit(actor, "review_policy.created", { type: "review_policy", id: p.id }, {});
      return p;
    });
  }

  async updatePolicy(actor: Actor, id: string, patch: ReviewPolicyPatch): Promise<ReviewPolicy> {
    this.requireNotAgent(actor);
    return this.tx(async () => {
      const cur = await this.getPolicy(id);
      if (cur.rev !== patch.rev) throw conflict(`review policy ${id} has changed (rev ${cur.rev}); read it again`);
      const { rev: _rev, ...fields } = patch;
      const next = this.parse(ReviewPolicy, { ...cur, ...fields });
      await this.checkPolicy(next);
      const saved = await this.save(this.policies, cur, next);
      // Open reviews keep the rules they started with.
      await this.emit(actor, "review_policy.updated", { type: "review_policy", id }, { fields: Object.keys(fields) });
      return saved;
    });
  }

  private async checkPolicy(p: ReviewPolicy) {
    if (p.review === "required" && !p.reviewers.length) throw invalid("a policy that requires review needs reviewers");
    if (p.mode === "quorum" && !p.quorum) throw invalid("quorum mode needs a quorum");
    for (const g of p.reviewers) {
      if (g.type === "persona" && !(await this.personas.get(g.id))) throw invalid(`unknown persona ${g.id}`);
      if (g.type === "agent" && !(await this.agents.get(g.id))) throw invalid(`unknown agent ${g.id}`);
    }
  }

  // ── Proposals ──────────────────────────────────────────────────────────────

  listProposals(filter: { status?: string; kind?: string; proposedBy?: string; claimedBy?: string } = {}, opts: { limit?: number; afterId?: string } = {}) {
    const { proposedBy, ...rest } = filter;
    const f: Record<string, string> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Record<string, string>;
    return this.proposals
      .list(f, { desc: true, ...opts })
      .then((ps) => (proposedBy ? ps.filter((p) => p.proposedBy.type !== "system" && p.proposedBy.id === proposedBy) : ps));
  }
  getProposal = (id: string) => this.must(this.proposals, "proposal", id);

  async createProposal(actor: Actor, input: ProposalCreate): Promise<Proposal> {
    if (actor.type !== "person" && actor.type !== "agent") throw forbidden("only people and agents can propose");
    return this.tx(async () => {
      if (input.parentId) await this.getProposal(input.parentId);
      const p = this.parse(Proposal, {
        id: newId("prp"),
        kind: input.kind,
        title: input.title,
        body: input.body ?? "",
        proposedBy: actor,
        systems: input.systems ?? [],
        labels: input.labels ?? [],
        parentId: input.parentId,
        status: input.submit === false ? "draft" : "open",
        ...this.stamp({}),
      });
      await this.proposals.insert(p);
      await this.emit(actor, "proposal.created", { type: "proposal", id: p.id }, { kind: p.kind, title: p.title, status: p.status });
      if (actor.type === "person") this.later(`prioritize ${actor.id}`, () => this.prioritize(actor.id));
      return p;
    });
  }

  private isProposer(actor: Actor, p: Proposal) {
    return actor.type !== "system" && p.proposedBy.type === actor.type && p.proposedBy.id === actor.id;
  }

  async updateProposal(actor: Actor, id: string, patch: ProposalPatch): Promise<Proposal> {
    return this.tx(async () => {
      const cur = await this.getProposal(id);
      if (!this.isProposer(actor, cur)) throw forbidden("only the proposer can edit a proposal");
      if (cur.status === "completed" || cur.status === "withdrawn") throw invalid(`proposal is ${cur.status}`);
      if (cur.rev !== patch.rev) throw conflict(`proposal ${id} has changed (rev ${cur.rev}); read it again`);
      const { rev: _rev, ...fields } = patch;
      const saved = await this.save(this.proposals, cur, this.parse(Proposal, { ...cur, ...fields }));
      await this.emit(actor, "proposal.updated", { type: "proposal", id }, { fields: Object.keys(fields) });
      return saved;
    });
  }

  private async setStatus(actor: Actor, p: Proposal, status: Proposal["status"], extra: Partial<Proposal> = {}, data: Record<string, unknown> = {}) {
    const saved = await this.save(this.proposals, p, { ...p, ...extra, status });
    await this.emit(actor, `proposal.${status === "open" ? "submitted" : status}`, { type: "proposal", id: p.id }, { from: p.status, ...data });
    return saved;
  }

  async submitProposal(actor: Actor, id: string): Promise<Proposal> {
    return this.tx(async () => {
      const p = await this.getProposal(id);
      if (!this.isProposer(actor, p)) throw forbidden("only the proposer can submit a proposal");
      if (p.status !== "draft") throw invalid(`proposal is ${p.status}, not draft`);
      return this.setStatus(actor, p, "open");
    });
  }

  async withdrawProposal(actor: Actor, id: string, reason?: string): Promise<Proposal> {
    return this.tx(async () => {
      const p = await this.getProposal(id);
      if (!this.isProposer(actor, p)) throw forbidden("only the proposer can withdraw a proposal");
      if (p.status === "completed" || p.status === "withdrawn") throw invalid(`proposal is ${p.status}`);
      for (const a of await this.artifacts.list({ proposalId: id, status: "in_review" })) await this.closeArtifact(actor, a, "withdrawn");
      return this.setStatus(actor, p, "withdrawn", { closedReason: reason }, { reason });
    });
  }

  /** An agent takes on an open proposal. */
  async claimProposal(actor: Actor, id: string): Promise<Proposal> {
    if (actor.type !== "agent") throw forbidden("only agents claim proposals");
    return this.tx(async () => {
      const p = await this.getProposal(id);
      return this.claim(actor, p);
    });
  }

  private async claim(actor: Extract<Actor, { type: "agent" }>, p: Proposal) {
    if (p.claimedBy === actor.id) return p;
    if (p.claimedBy) throw conflict(`proposal is claimed by ${p.claimedBy}`);
    if (p.status !== "open") throw invalid(`proposal is ${p.status}; only open proposals can be claimed`);
    const agent = await this.getAgent(actor.id);
    if (agent.handles.length && !agent.handles.includes(p.kind)) throw forbidden(`agent ${agent.id} does not handle ${p.kind} proposals`);
    return this.setStatus(actor, p, "in_progress", { claimedBy: actor.id });
  }

  /** The working agent (or the proposer) marks the work finished. Nothing may still be in review. */
  async completeProposal(actor: Actor, id: string, reason?: string): Promise<Proposal> {
    return this.tx(async () => {
      const p = await this.getProposal(id);
      const isClaimer = actor.type === "agent" && p.claimedBy === actor.id;
      if (!isClaimer && !this.isProposer(actor, p)) throw forbidden("only the working agent or the proposer can complete a proposal");
      if (p.status !== "in_progress") throw invalid(`proposal is ${p.status}, not in progress`);
      if ((await this.artifacts.list({ proposalId: id, status: "in_review" })).length) throw invalid("artifacts are still in review");
      return this.setStatus(actor, p, "completed", { closedReason: reason }, { reason });
    });
  }

  /** A person sets (pins) a proposal's priority, or `null` unpins it for the proposer's prioritization delegate. */
  async setProposalPriority(actor: Actor, id: string, input: PriorityInput): Promise<Proposal> {
    this.requirePerson(actor);
    return this.tx(async () => {
      const p = await this.getProposal(id);
      const priority = input.level ? { level: input.level, setBy: actor, reason: input.reason, pinned: true, at: this.iso() } : undefined;
      const saved = await this.save(this.proposals, p, { ...p, priority });
      await this.emit(actor, "proposal.prioritized", { type: "proposal", id }, { level: input.level, reason: input.reason, pinned: !!priority });
      if (!priority && p.proposedBy.type === "person") {
        const pid = p.proposedBy.id;
        this.later(`prioritize ${pid}`, () => this.prioritize(pid));
      }
      return saved;
    });
  }

  // ── Artifacts ──────────────────────────────────────────────────────────────

  listArtifacts(filter: { proposalId?: string; status?: string; kind?: string } = {}, opts: { limit?: number; afterId?: string } = {}) {
    const f = Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined)) as Record<string, string>;
    return this.artifacts.list(f, { desc: true, ...opts });
  }
  getArtifact = (id: string) => this.must(this.artifacts, "artifact", id);
  listReviews = async (artifactId: string) => (await this.reviews.list({ artifactId })).sort((a, b) => a.at.localeCompare(b.at));

  /**
   * Submit work for review. The matching review policy is copied onto the artifact; if it needs
   * no review the artifact is approved at once, otherwise reviewers' queues are filled.
   */
  async submitArtifact(actor: Actor, proposalId: string, input: ArtifactCreate): Promise<Artifact> {
    return this.tx(async () => {
      let p = await this.getProposal(proposalId);
      if (p.status !== "open" && p.status !== "in_progress") throw invalid(`proposal is ${p.status}`);
      if (actor.type === "agent") p = await this.claim(actor, p);
      else if (!this.isProposer(actor, p)) throw forbidden("only the working agent or the proposer can submit artifacts");
      else if (p.status === "open") p = await this.setStatus(actor, p, "in_progress");

      let revision = 1;
      if (input.supersedes) {
        const prev = await this.getArtifact(input.supersedes);
        if (prev.proposalId !== proposalId) throw invalid("an artifact can only supersede one from the same proposal");
        if (prev.status !== "rejected" && prev.status !== "in_review") throw invalid(`cannot supersede a ${prev.status} artifact`);
        revision = prev.revision + 1;
        await this.closeArtifact(actor, prev, "superseded");
      }

      const risk = input.risk ?? "medium";
      const policy = selectPolicy(await this.policies.list(), { artifactKind: input.kind, proposalKind: p.kind, risk });
      if (!policy) throw invalid(`no review policy matches a ${input.kind} artifact; add a fallback policy with an empty match`);
      const art = this.parse(Artifact, {
        ...input,
        id: newId("art"),
        proposalId,
        summary: input.summary ?? "",
        attachments: input.attachments ?? [],
        metadata: input.metadata ?? {},
        risk,
        revision,
        producedBy: actor,
        status: "in_review",
        review: {
          policyId: policy.id,
          required: policy.review === "required",
          mode: policy.mode,
          reviewers: policy.reviewers,
          quorum: policy.quorum,
          veto: policy.veto,
          dueAt: new Date(this.now().getTime() + policy.slaHours * 3_600_000).toISOString(),
          onTimeout: policy.onTimeout,
          escalatedTo: [],
        },
        ...this.stamp({}),
      });
      await this.artifacts.insert(art);
      await this.emit(actor, "artifact.submitted", { type: "artifact", id: art.id }, { proposalId, kind: art.kind, revision, policy: policy.id });
      return this.syncReview(art);
    });
  }

  async withdrawArtifact(actor: Actor, id: string): Promise<Artifact> {
    return this.tx(async () => {
      const a = await this.getArtifact(id);
      if (reviewerIdentity(a.producedBy) !== reviewerIdentity(actor)) throw forbidden("only the producer can withdraw an artifact");
      if (a.status !== "in_review") throw invalid(`artifact is ${a.status}`);
      return this.closeArtifact(actor, a, "withdrawn");
    });
  }

  private async closeArtifact(actor: Actor, a: Artifact, status: "withdrawn" | "superseded") {
    const saved = await this.save(this.artifacts, a, { ...a, status });
    await this.closeQueue(a.id, "cancelled");
    await this.emit(actor, `artifact.${status}`, { type: "artifact", id: a.id }, { proposalId: a.proposalId });
    return saved;
  }

  // ── Reviews ────────────────────────────────────────────────────────────────

  /** A person or an agent reviewer gives a verdict. Rejections need a comment. */
  async reviewArtifact(actor: Actor, artifactId: string, input: ReviewCreate): Promise<{ review: Review; artifact: Artifact }> {
    if (actor.type !== "person" && actor.type !== "agent") throw forbidden("only people and agents review");
    if (input.verdict === "reject" && !input.comment?.trim()) throw invalid("a rejection needs a comment");
    return this.tx(async () => {
      const art = await this.getArtifact(artifactId);
      if (art.status !== "in_review") throw invalid(`artifact is ${art.status}`);
      const awaited = awaitingGroups(art.review, await this.listReviews(art.id));
      let candidates: string[];
      if (actor.type === "agent") candidates = awaited.filter((g) => g === `agent:${actor.id}`);
      else {
        const [person, proposal] = await Promise.all([this.getPerson(actor.id), this.getProposal(art.proposalId)]);
        candidates = awaited.filter((g) => eligible(g, person, proposal));
      }
      if (input.group && !candidates.includes(input.group)) throw forbidden(`you cannot review as ${input.group} now (waiting on: ${awaited.join(", ") || "nobody"})`);
      const group = input.group ?? candidates[0];
      if (!group) throw forbidden(`this artifact is not waiting on you (waiting on: ${awaited.join(", ") || "nobody"})`);
      const review = await this.addReview(actor, art, group, input.verdict, input.comment ?? "");
      return { review, artifact: await this.syncReview(art) };
    });
  }

  private async addReview(actor: Actor, art: Artifact, group: string, verdict: Review["verdict"], comment: string, confidence?: number) {
    const review: Review = { id: newId("rev"), artifactId: art.id, actor, group, verdict, comment, confidence, at: this.iso() };
    await this.reviews.insert(review);
    await this.emit(actor, "review.recorded", { type: "artifact", id: art.id }, { reviewId: review.id, group, verdict, comment });
    return review;
  }

  /**
   * Bring an in-review artifact up to date with its reviews: resolve it if the rules say so,
   * otherwise make sure exactly the people it is waiting on have it in their queue.
   */
  private async syncReview(art: Artifact): Promise<Artifact> {
    if (art.status !== "in_review") return art;
    const reviews = await this.listReviews(art.id);
    const outcome = evaluate(art.review, reviews);
    if (outcome !== "pending") {
      if (!art.review.required) return this.resolve(art, "approved", "policy");
      const deciding = [...reviews].reverse().find((r) => (r.verdict === "approve") === (outcome === "approved"))!;
      const comment = outcome === "rejected" ? reviews.filter((r) => r.verdict === "reject").map((r) => r.comment).join("\n\n") : deciding.comment;
      return this.resolve(art, outcome, viaOf(deciding.actor), deciding.actor, comment);
    }

    const proposal = await this.getProposal(art.proposalId);
    const reviewed = new Set(reviews.map((r) => reviewerIdentity(r.actor)));
    const want = new Map<string, string>(); // personId → group
    const people = await this.people.list({ active: true });
    for (const g of awaitingGroups(art.review, reviews)) {
      if (splitKey(g)[0] === "agent") continue; // agents watch the event stream
      for (const p of people) if (!want.has(p.id) && !reviewed.has(`person:${p.id}`) && eligible(g, p, proposal)) want.set(p.id, g);
    }
    if (!want.size && !awaitingGroups(art.review, reviews).some((g) => g.startsWith("agent:"))) {
      await this.emit(SYSTEM, "review.unroutable", { type: "artifact", id: art.id }, { awaiting: awaitingGroups(art.review, reviews) });
    }

    const touched = new Set<string>();
    for (const item of await this.openQueueFor(art.id)) {
      const g = want.get(item.personId);
      if (g === item.group) {
        want.delete(item.personId);
        continue;
      }
      await this.save(this.queueItems, item, { ...item, state: reviewed.has(`person:${item.personId}`) ? "resolved" : "cancelled" });
      touched.add(item.personId);
    }
    for (const [personId, group] of want) {
      const d = await this.getDelegate(personId, "decision");
      const item: QueueItem = {
        id: newId("que"),
        personId,
        artifactId: art.id,
        proposalId: art.proposalId,
        group,
        state: d.enabled ? "delegate_pending" : "awaiting_human",
        dueAt: art.review.dueAt,
        ...this.stamp({}),
      };
      await this.queueItems.insert(item);
      await this.emit(SYSTEM, "queue.added", { type: "queue", id: item.id }, { personId, artifactId: art.id, group, state: item.state });
      if (d.enabled) this.later(`decision ${item.id}`, () => this.runDecisionDelegate(item.id));
      touched.add(personId);
    }
    for (const pid of touched) this.later(`prioritize ${pid}`, () => this.prioritize(pid));
    return art;
  }

  private async resolve(art: Artifact, verdict: "approved" | "rejected", via: NonNullable<Artifact["resolution"]>["via"], by?: Actor, comment?: string) {
    const saved = await this.save(this.artifacts, art, { ...art, status: verdict, resolution: { verdict, via, by, comment, at: this.iso() } });
    const people = await this.closeQueue(art.id);
    await this.emit(by ?? SYSTEM, `artifact.${verdict}`, { type: "artifact", id: art.id }, { proposalId: art.proposalId, via, comment });
    for (const pid of people) this.later(`prioritize ${pid}`, () => this.prioritize(pid));
    return saved;
  }

  private openQueueFor = async (artifactId: string) => (await this.queueItems.list({ artifactId })).filter((i) => OPEN_QUEUE.includes(i.state));
  private openQueue = async (personId: string) => (await this.queueItems.list({ personId })).filter((i) => OPEN_QUEUE.includes(i.state));

  /** Close every open queue item for an artifact. People who reviewed are resolved; the rest cancelled. */
  private async closeQueue(artifactId: string, force?: "cancelled") {
    const reviewed = new Set((await this.listReviews(artifactId)).map((r) => reviewerIdentity(r.actor)));
    const people = new Set<string>();
    for (const item of await this.openQueueFor(artifactId)) {
      const state = force ?? (reviewed.has(`person:${item.personId}`) ? "resolved" : "cancelled");
      await this.save(this.queueItems, item, { ...item, state });
      people.add(item.personId);
    }
    return people;
  }

  // ── Queue ──────────────────────────────────────────────────────────────────

  /**
   * What is waiting on a person, in the order they should take it: by their prioritization
   * delegate's ranking when it is on, otherwise by deadline.
   */
  async queue(personId: string, opts: { include?: "open" | "all"; limit?: number } = {}): Promise<{ orderedBy: "delegate" | "deadline"; items: QueueEntry[] }> {
    await this.getPerson(personId);
    const all = await this.queueItems.list({ personId });
    const items = opts.include === "all" ? all : all.filter((i) => OPEN_QUEUE.includes(i.state));
    const pd = await this.getDelegate(personId, "prioritization");
    const ranked = pd.enabled && pd.limits.rankQueue;
    items.sort(
      (a, b) =>
        (ranked ? priorityRank(a.priority?.level) - priorityRank(b.priority?.level) || (a.priority?.rank ?? 1e9) - (b.priority?.rank ?? 1e9) : 0) ||
        a.dueAt.localeCompare(b.dueAt) ||
        a.id.localeCompare(b.id),
    );
    const out: QueueEntry[] = [];
    for (const i of items.slice(0, opts.limit ?? 200)) {
      const artifact = await this.getArtifact(i.artifactId);
      const p = await this.getProposal(i.proposalId);
      out.push({ ...i, artifact, proposal: { id: p.id, kind: p.kind, title: p.title } });
    }
    return { orderedBy: ranked ? "delegate" : "deadline", items: out };
  }

  // ── Decision delegate ──────────────────────────────────────────────────────
  //
  // A delegate's answer can come from the server's own model (when a provider is configured) or
  // from an MCP client's model that fetched the prompt. Either way it goes through
  // applyDecision, so the same guardrails apply whoever produced it.

  /** What a person's decision delegate must answer for a queue item, or why it may not act. */
  async decisionRequest(itemId: string): Promise<
    | { ok: true; item: QueueItem; delegate: DecisionDelegate; artifact: Artifact; system: string; prompt: string }
    | { ok: false; reason: string }
  > {
    const item = await this.queueItems.get(itemId);
    if (!item || !OPEN_QUEUE.includes(item.state)) return { ok: false, reason: "this queue item is no longer open" };
    const artifact = await this.getArtifact(item.artifactId);
    if (artifact.status !== "in_review") return { ok: false, reason: `the artifact is ${artifact.status}` };
    const delegate = await this.getDelegate(item.personId, "decision");
    const skip = decisionIneligible(delegate, artifact);
    if (skip) return { ok: false, reason: skip };
    const [person, personas, proposal] = await Promise.all([this.getPerson(item.personId), this.personas.list(), this.getProposal(artifact.proposalId)]);
    return { ok: true, item, delegate, artifact, system: DECISION_SYSTEM, prompt: decisionPrompt(delegate, person, personas, proposal, artifact, item.group) };
  }

  /**
   * Apply a decision delegate's answer to a queue item. Guardrails are applied here: low
   * confidence, an unallowed rejection or a rejection without reasons become a deferral.
   * `version` must be the delegate version the answer was produced under.
   */
  async applyDecision(itemId: string, raw: Judgement, version: number): Promise<{ outcome: "approve" | "reject" | "defer"; rationale: string; artifact: Artifact }> {
    return this.tx(async () => {
      const item = await this.queueItems.get(itemId);
      if (!item || !OPEN_QUEUE.includes(item.state)) throw invalid("this queue item is no longer open");
      const art = await this.getArtifact(item.artifactId);
      if (art.status !== "in_review") throw invalid(`the artifact is ${art.status}`);
      const d = await this.getDelegate(item.personId, "decision");
      if (d.version !== version) throw conflict(`the delegate is at version ${d.version}, not ${version}; fetch the prompt again`);
      const subject = { type: "artifact" as const, id: art.id };
      const skip = decisionIneligible(d, art);
      const j = skip ? { ...raw, verdict: "defer" as const, rationale: skip } : applyGuardrails(d.limits, raw);
      const stillAwaited = awaitingGroups(art.review, await this.listReviews(art.id)).includes(item.group);
      if (j.verdict === "defer" || !stillAwaited) {
        await this.recordRun(d, subject, "defer", j.rationale, j.confidence);
        await this.toHuman(item.id, j.rationale);
        return { outcome: "defer" as const, rationale: j.rationale, artifact: art };
      }
      await this.recordRun(d, subject, j.verdict, j.rationale, j.confidence);
      await this.addReview(this.delegateActor(d), art, item.group, j.verdict, j.rationale, j.confidence);
      await this.save(this.queueItems, item, { ...item, state: "resolved" });
      return { outcome: j.verdict, rationale: j.rationale, artifact: await this.syncReview(art) };
    });
  }

  /**
   * Server-side run. Items the delegate may not act on go to the person at once. Without a
   * configured model, eligible items stay `delegate_pending` for an MCP client to answer
   * (the person can still review them).
   */
  async runDecisionDelegate(itemId: string): Promise<void> {
    const req = await this.decisionRequest(itemId);
    if (!req.ok) {
      await this.tx(async () => {
        const item = await this.queueItems.get(itemId);
        if (!item || item.state !== "delegate_pending") return;
        const d = await this.getDelegate(item.personId, "decision");
        if (d.enabled) await this.recordRun(d, { type: "artifact", id: item.artifactId }, "skipped", req.reason);
        await this.toHuman(item.id, req.reason);
      });
      return;
    }
    if (!this.providers) return;
    const d = req.delegate;
    let raw: Judgement;
    try {
      raw = await this.providers.get(d.provider?.id).structured({ task: "delegate.decision", system: req.system, prompt: req.prompt, schema: JudgementSchema, model: d.provider?.model, effort: "medium" });
    } catch (e) {
      await this.tx(async () => {
        await this.recordRun(d, { type: "artifact", id: req.artifact.id }, "error", String((e as Error).message ?? e));
        await this.toHuman(itemId, "the delegate failed; see its runs");
      });
      return;
    }
    try {
      await this.applyDecision(itemId, raw, d.version);
    } catch (e) {
      if (!(e instanceof EngineError)) throw e; // things moved on while the model was thinking
    }
  }

  private async toHuman(itemId: string, because: string) {
    const item = await this.queueItems.get(itemId);
    if (!item || !OPEN_QUEUE.includes(item.state)) return;
    await this.save(this.queueItems, item, { ...item, state: "awaiting_human", deferredBecause: because });
    this.later(`prioritize ${item.personId}`, () => this.prioritize(item.personId));
  }

  // ── Prioritization delegate ────────────────────────────────────────────────

  /** What a person's prioritization delegate must rank, or why there is nothing to do. */
  async prioritizationRequest(personId: string): Promise<
    | { ok: true; delegate: PrioritizationDelegate; items: RankItem[]; fingerprint: string; system: string; prompt: string }
    | { ok: false; reason: string }
  > {
    const d = await this.getDelegate(personId, "prioritization");
    if (!d.enabled) return { ok: false, reason: "the prioritization delegate is off" };
    if (!d.instructions.trim()) return { ok: false, reason: "no instructions written" };
    const now = this.now();
    const ageHours = (iso: string) => Math.round((now.getTime() - Date.parse(iso)) / 360_000) / 10;
    const items: RankItem[] = [];
    if (d.limits.rankQueue) {
      for (const q of (await this.openQueue(personId)).filter((i) => i.state === "awaiting_human")) {
        const a = await this.getArtifact(q.artifactId);
        const p = await this.getProposal(q.proposalId);
        items.push({ kind: "review", id: q.id, title: a.title, artifactKind: a.kind, proposalKind: p.kind, risk: a.risk, dueAt: q.dueAt, ageHours: ageHours(a.createdAt), summary: a.summary.slice(0, 500) });
      }
    }
    if (d.limits.setProposalPriority) {
      for (const p of await this.listProposals({ proposedBy: personId })) {
        if ((p.status !== "open" && p.status !== "in_progress") || p.priority?.pinned || p.proposedBy.type !== "person") continue;
        items.push({ kind: "proposal", id: p.id, title: p.title, proposalKind: p.kind, status: p.status, ageHours: ageHours(p.createdAt), summary: p.body.slice(0, 500) });
      }
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([d.version, items.map((i) => `${i.kind}:${i.id}:${i.status ?? ""}`).sort()]))
      .digest("hex");
    const [person, personas] = await Promise.all([this.getPerson(personId), this.personas.list()]);
    return { ok: true, delegate: d, items, fingerprint, system: PRIORITIZATION_SYSTEM, prompt: prioritizationPrompt(d, person, personas, items, now) };
  }

  /**
   * Apply a prioritization delegate's ranking. Only items it was asked about count (others are
   * ignored), each once; pinned proposals are never changed. `version` must be the delegate
   * version the ranking was produced under.
   */
  async applyRanking(personId: string, ranked: Ranking["items"], version: number): Promise<{ applied: number; ignored: number }> {
    const req = await this.prioritizationRequest(personId);
    if (!req.ok) throw invalid(req.reason);
    const d = req.delegate;
    if (d.version !== version) throw conflict(`the delegate is at version ${d.version}, not ${version}; fetch the prompt again`);
    return this.tx(async () => {
      const asked = new Map(req.items.map((i) => [i.id, i]));
      const seen = new Set<string>();
      const at = this.iso();
      let rank = 0;
      for (const r of ranked) {
        const input = asked.get(r.id);
        if (!input || seen.has(r.id) || !PRIORITY_LEVELS.includes(r.level)) continue;
        seen.add(r.id);
        if (input.kind === "review") {
          const q = await this.queueItems.get(r.id);
          if (!q || q.state !== "awaiting_human") continue;
          await this.save(this.queueItems, q, { ...q, priority: { level: r.level, reason: r.reason, delegateId: d.id, version: d.version, rank: rank++, at } });
        } else {
          const p = await this.proposals.get(r.id);
          if (!p || p.priority?.pinned || p.priority?.level === r.level) continue; // pinned by a person, or unchanged
          await this.save(this.proposals, p, { ...p, priority: { level: r.level, setBy: this.delegateActor(d), reason: r.reason, pinned: false, at } });
          await this.emit(this.delegateActor(d), "proposal.prioritized", { type: "proposal", id: p.id }, { level: r.level, reason: r.reason, pinned: false });
        }
      }
      await this.rankings.upsert({ id: personId, personId, version: d.version, fingerprint: req.fingerprint, at, rev: 1 });
      await this.recordRun(d, { type: "queue", id: personId }, "ranked", `${seen.size} of ${req.items.length} items ranked`);
      return { applied: seen.size, ignored: ranked.length - seen.size };
    });
  }

  /** Server-side run (needs a configured model). Skips when nothing changed since the last ranking. */
  async prioritize(personId: string): Promise<void> {
    if (!this.providers) return;
    if (this.ranking.has(personId)) {
      this.ranking.set(personId, true); // busy: run once more when done
      return;
    }
    this.ranking.set(personId, false);
    try {
      await this.prioritizeOnce(personId);
    } finally {
      const again = this.ranking.get(personId);
      this.ranking.delete(personId);
      if (again) this.background(`prioritize ${personId}`, () => this.prioritize(personId));
    }
  }

  private async prioritizeOnce(personId: string) {
    const req = await this.prioritizationRequest(personId);
    if (!req.ok || (!req.delegate.limits.rankQueue && !req.delegate.limits.setProposalPriority)) return;
    if ((await this.rankings.get(personId))?.fingerprint === req.fingerprint) return;
    const d = req.delegate;
    let ranked: Ranking["items"] = [];
    if (req.items.length) {
      try {
        ranked = (await this.providers!.get(d.provider?.id).structured({ task: "delegate.prioritization", system: req.system, prompt: req.prompt, schema: RankingSchema, model: d.provider?.model, effort: "low" })).items;
      } catch (e) {
        await this.tx(() => this.recordRun(d, { type: "queue", id: personId }, "error", String((e as Error).message ?? e)));
        return;
      }
    }
    try {
      await this.applyRanking(personId, ranked, d.version);
    } catch (e) {
      if (!(e instanceof EngineError)) throw e;
    }
  }

  // ── SLA ────────────────────────────────────────────────────────────────────

  /** Apply review deadlines: escalate, approve or reject overdue artifacts per their rules. Run on a timer. */
  async sweep(now = this.now()): Promise<Artifact[]> {
    const changed: Artifact[] = [];
    for (const art of await this.artifacts.list({ status: "in_review" })) {
      const action = timeout(art.review, now);
      if (action === "none") continue;
      await this.tx(async () => {
        const cur = await this.getArtifact(art.id);
        if (cur.status !== "in_review") return;
        if (action === "approve" || action === "reject") {
          changed.push(await this.resolve(cur, action === "approve" ? "approved" : "rejected", "timeout", SYSTEM, `No decision within the SLA; the policy ${action}s on timeout.`));
          return;
        }
        const targets = escalationTargets(cur.review, await this.personas.list());
        if (!targets.length) {
          if (cur.metadata.overdueNotified) return;
          await this.emit(SYSTEM, "review.overdue", { type: "artifact", id: cur.id }, { reason: "no persona to escalate to" });
          await this.save(this.artifacts, cur, { ...cur, metadata: { ...cur.metadata, overdueNotified: true } });
          return;
        }
        const next = await this.save(this.artifacts, cur, { ...cur, review: { ...cur.review, escalatedTo: targets } });
        await this.emit(SYSTEM, "artifact.escalated", { type: "artifact", id: cur.id }, { to: targets });
        changed.push(await this.syncReview(next));
      });
    }
    return changed;
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  events(q: { after?: number; subjectId?: string; type?: string; limit?: number }) {
    return this.storage.events.list(q);
  }
  subscribe(fn: (e: Event) => void) {
    return this.storage.events.subscribe(fn);
  }
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
