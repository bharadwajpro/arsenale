export type ErrorCode = "invalid" | "forbidden" | "not_found" | "conflict";

/** Every error the engine raises on purpose. MCP tools return it as a tool error, `code: message`. */
export class EngineError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string, id: string) => new EngineError("not_found", `${what} ${id} not found`);
export const forbidden = (why: string) => new EngineError("forbidden", why);
export const invalid = (why: string, details?: unknown) => new EngineError("invalid", why, details);
export const conflict = (why: string) => new EngineError("conflict", why);
