import { z } from "zod/v4";
import "./api"; // registers the request and response schemas
import { models, SPEC_VERSION } from "./models";

/**
 * Every named schema as a JSON Schema (draft 2020-12) file: `{ "<Name>.schema.json": text }`.
 * Each file's `$id` is its own file name, so `$ref`s between files resolve wherever they are hosted.
 * Request bodies are emitted in their input form (fields with defaults are optional).
 */
export function jsonSchemas(): Record<string, string> {
  const { schemas } = z.toJSONSchema(models, { uri: (id) => `./${id}.schema.json`, io: "input" });
  return Object.fromEntries(
    Object.entries(schemas)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, schema]) => [`${id}.schema.json`, JSON.stringify({ ...schema, "x-arsenale-spec": SPEC_VERSION }, null, 2) + "\n"]),
  );
}
