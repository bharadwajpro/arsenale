import { AnthropicProvider } from "./anthropic";
import { Providers } from "./types";

export * from "./types";
export { AnthropicProvider } from "./anthropic";

/**
 * Models the server may use to run delegates itself. `ARSENALE_LLM=anthropic` (or an
 * ANTHROPIC_API_KEY in the environment) enables Claude. Without one, the server runs no model:
 * MCP clients run delegates through the delegate prompts.
 */
export function providersFromEnv(): Providers | undefined {
  const choice = process.env.ARSENALE_LLM ?? (process.env.ANTHROPIC_API_KEY ? "anthropic" : "none");
  if (choice === "none") return undefined;
  if (choice !== "anthropic") throw new Error(`unknown ARSENALE_LLM ${choice} (use anthropic or none)`);
  return new Providers([new AnthropicProvider()]);
}
