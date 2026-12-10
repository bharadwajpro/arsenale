/** Writes the JSON Schemas for every named model to spec/schemas/ at the repo root. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonSchemas } from "../src/json-schema";

const out = join(import.meta.dir, "../../../spec/schemas");
mkdirSync(out, { recursive: true });
const files = jsonSchemas();
for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
console.log(`wrote ${Object.keys(files).length} schemas to ${out}`);
