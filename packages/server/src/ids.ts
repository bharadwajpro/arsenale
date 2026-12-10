import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

let lastMs = 0;
let seq = 0;

/**
 * Time-sortable id with a type prefix: `prp_01jf0c…`. Ids made by one process sort in creation
 * order even within the same millisecond (a counter follows the timestamp).
 */
export function newId(prefix: string): string {
  const ms = Date.now();
  seq = ms === lastMs ? seq + 1 : 0;
  lastMs = ms;
  let t = ms;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let counter = "";
  for (let i = 0, n = seq; i < 3; i++, n = Math.floor(n / 32)) counter = ALPHABET[n % 32] + counter;
  const rand = [...randomBytes(6)].map((b) => ALPHABET[b % 32]).join("");
  return `${prefix}_${time}${counter}${rand}`;
}

export const nowIso = () => new Date().toISOString();
