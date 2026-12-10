import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { Actor, DelegateKind, ReviewPolicyCreate } from "@arsenale/spec";
import type { Engine } from "./engine";

/** The `defaults/` folder shipped with Arsenale. */
export const DEFAULTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../defaults");
const SYSTEM: Actor = { type: "system" };

/** Built-in template ids are stable, so personas can point at them. */
export const builtinTemplateId = (kind: DelegateKind, personaId: string) => `tpl_${kind}_${personaId}`;

type PersonaFile = { id: string; name: string; description?: string; responsibilities?: string[]; escalatesTo?: string | null };

/**
 * Add the built-in personas, delegate templates and review policies that are missing. Never
 * overwrites: once a workspace has a record, edits to it belong to the team.
 *
 *   personas/<id>.yaml                     id, name, description, responsibilities, escalatesTo
 *   delegates/decision/<id>.md             decision delegate template for that persona
 *   delegates/prioritization/<id>.md       prioritization delegate template for that persona
 *   review-policies.yaml                   { policies: ReviewPolicyCreate[] }
 */
export async function seedDefaults(engine: Engine, dir = DEFAULTS_DIR): Promise<{ added: string[] }> {
  const added: string[] = [];
  const personaDir = join(dir, "personas");
  const personas = (existsSync(personaDir) ? readdirSync(personaDir).filter((f) => f.endsWith(".yaml")).sort() : []).map(
    (f) => parse(readFileSync(join(personaDir, f), "utf8")) as PersonaFile,
  );

  // Templates first: personas point at them.
  const haveTemplates = new Set((await engine.listTemplates()).map((t) => t.id));
  for (const p of personas) {
    for (const kind of ["decision", "prioritization"] as const) {
      const file = join(dir, "delegates", kind, `${p.id}.md`);
      const id = builtinTemplateId(kind, p.id);
      if (!existsSync(file) || haveTemplates.has(id)) continue;
      await engine.createTemplate(
        SYSTEM,
        { id, kind, name: `${p.name} (${kind})`, description: `Default ${kind} delegate for the ${p.name} persona.`, instructions: readFileSync(file, "utf8") },
        "builtin",
      );
      haveTemplates.add(id);
      added.push(`template ${id}`);
    }
  }

  // Personas in escalation order, so each target exists before anyone points at it.
  const existing = new Set((await engine.listPersonas({ includeArchived: true })).map((p) => p.id));
  const pending = personas.filter((p) => !existing.has(p.id));
  while (pending.length) {
    const i = pending.findIndex((p) => !p.escalatesTo || existing.has(p.escalatesTo));
    if (i === -1) throw new Error(`persona escalation chain is broken among: ${pending.map((p) => p.id).join(", ")}`);
    const p = pending.splice(i, 1)[0]!;
    const template = (kind: DelegateKind) => (haveTemplates.has(builtinTemplateId(kind, p.id)) ? builtinTemplateId(kind, p.id) : undefined);
    await engine.createPersona(
      SYSTEM,
      {
        id: p.id,
        name: p.name,
        description: p.description ?? "",
        responsibilities: p.responsibilities ?? [],
        escalatesTo: p.escalatesTo ?? null,
        delegateTemplates: { decision: template("decision"), prioritization: template("prioritization") },
      },
      "builtin",
    );
    existing.add(p.id);
    added.push(`persona ${p.id}`);
  }

  const policyFile = join(dir, "review-policies.yaml");
  if (existsSync(policyFile)) {
    const have = new Set((await engine.listPolicies()).map((p) => p.id));
    for (const p of (parse(readFileSync(policyFile, "utf8")) as { policies: ReviewPolicyCreate[] }).policies) {
      if (have.has(p.id)) continue;
      await engine.createPolicy(SYSTEM, p);
      added.push(`policy ${p.id}`);
    }
  }
  return { added };
}
