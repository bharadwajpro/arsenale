import type { z } from "zod/v4";
import { Engine, Providers, seedDefaults, SqliteStorage, type LLMProvider } from "../src";

export type Script = { decision?: (prompt: string) => unknown; prioritization?: (prompt: string) => unknown };

/** A model that answers from a script, counting calls. */
class ScriptedProvider implements LLMProvider {
  readonly id = "scripted";
  calls = { decision: 0, prioritization: 0 };
  constructor(private script: Script) {}
  async structured<S extends z.ZodType>(req: { task: string; prompt: string; schema: S }) {
    if (req.task === "delegate.decision") {
      this.calls.decision++;
      return req.schema.parse(this.script.decision?.(req.prompt) ?? { verdict: "defer", confidence: 0, rationale: "unscripted" }) as z.infer<S>;
    }
    this.calls.prioritization++;
    return req.schema.parse(this.script.prioritization?.(req.prompt) ?? { items: [] }) as z.infer<S>;
  }
}

/**
 * A fresh engine on in-memory SQLite with the built-in defaults, five people (one per persona,
 * two engineers) and two agents. Pass `model: false` for a server that runs no model itself.
 */
export async function setup(script: Script = {}, opts: { now?: () => Date; model?: boolean } = {}) {
  const provider = new ScriptedProvider(script);
  const engine = new Engine({
    storage: new SqliteStorage(),
    providers: opts.model === false ? undefined : new Providers([provider]),
    now: opts.now,
    onBackgroundError: (l, e) => {
      throw new Error(`${l}: ${e}`);
    },
  });
  await seedDefaults(engine);
  const sys = { type: "system" as const };
  await engine.createPerson(sys, { id: "ada", name: "Ada", roles: [{ personaId: "software-engineer" }] });
  await engine.createPerson(sys, { id: "linus", name: "Linus", roles: [{ personaId: "software-engineer" }] });
  await engine.createPerson(sys, { id: "priya", name: "Priya", roles: [{ personaId: "product-manager" }] });
  await engine.createPerson(sys, { id: "jon", name: "Jon", roles: [{ personaId: "project-manager" }] });
  await engine.createPerson(sys, { id: "maya", name: "Maya", roles: [{ personaId: "people-manager" }] });
  await engine.registerAgent(sys, { id: "researcher", name: "Researcher", handles: ["research"] });
  await engine.registerAgent(sys, { id: "builder", name: "Builder" });
  return { engine, calls: provider.calls };
}

export const person = (id: string) => ({ type: "person" as const, id });
export const agent = (id: string) => ({ type: "agent" as const, id });
export const md = (body: string) => ({ format: "markdown" as const, body });
