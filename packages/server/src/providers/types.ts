import type { z } from "zod/v4";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * An LLM provider. Delegates (and later, agents) only need one capability: a structured call
 * whose reply is validated against a schema. Implement this to plug in any model or vendor.
 */
export interface LLMProvider {
  readonly id: string;
  structured<S extends z.ZodType>(req: {
    /** What the call is for (`delegate.decision`, `delegate.prioritization`). Lets a provider route or log by task. */
    task: string;
    system: string;
    prompt: string;
    schema: S;
    model?: string;
    effort?: Effort;
  }): Promise<z.infer<S>>;
}

/** Providers by id, plus the workspace default. */
export class Providers {
  private byId = new Map<string, LLMProvider>();
  constructor(
    providers: LLMProvider[],
    private defaultId = providers[0]?.id,
  ) {
    for (const p of providers) this.byId.set(p.id, p);
  }
  get(id?: string): LLMProvider {
    const p = this.byId.get(id ?? this.defaultId ?? "");
    if (!p) throw new Error(`no LLM provider ${id ?? "(default)"}`);
    return p;
  }
  get defaultProvider() {
    return this.get();
  }
  list() {
    return [...this.byId.keys()];
  }
}
