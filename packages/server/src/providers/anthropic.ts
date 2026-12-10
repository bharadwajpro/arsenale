import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod/v4";
import type { Effort, LLMProvider } from "./types";

/** Claude via the Anthropic API. Credentials come from the environment (`ant auth login` or ANTHROPIC_API_KEY). */
export class AnthropicProvider implements LLMProvider {
  readonly id = "anthropic";
  private client = new Anthropic();
  constructor(private defaultModel = process.env.ARSENALE_MODEL ?? "claude-opus-5-5") {}

  async structured<S extends z.ZodType>(req: { task: string; system: string; prompt: string; schema: S; model?: string; effort?: Effort }) {
    const res = await this.client.beta.messages.parse({
      model: req.model ?? this.defaultModel,
      max_tokens: 16000,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
      output_config: { effort: req.effort ?? "medium", format: betaZodOutputFormat(req.schema) },
      // If a safety classifier declines, the API re-runs the request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (res.stop_reason === "refusal") throw new Error(`model declined: ${res.stop_details?.explanation ?? "refusal"}`);
    if (res.stop_reason === "max_tokens") throw new Error("model output truncated (max_tokens)");
    if (res.parsed_output == null) throw new Error("model returned no parseable output");
    return res.parsed_output as z.infer<S>;
  }
}
