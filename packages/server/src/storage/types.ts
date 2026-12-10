import type { Event } from "@arsenale/spec";

/**
 * Storage port. The engine only talks to storage through this interface, so a Postgres (or any
 * other) adapter can replace SQLite without touching the domain code.
 */
export type CollectionName =
  | "personas"
  | "delegate_templates"
  | "people"
  | "delegates"
  | "delegate_versions"
  | "delegate_runs"
  | "agents"
  | "policies"
  | "proposals"
  | "artifacts"
  | "reviews"
  | "queue"
  | "rankings";

export type Filter = Record<string, string | number | boolean | null>;
export type Doc = { id: string; rev?: number };

export interface Collection<T extends Doc> {
  get(id: string): Promise<T | undefined>;
  /** Equality filter on top-level fields. Results in id order (ids are time-sortable). */
  list(filter?: Filter, opts?: { limit?: number; afterId?: string; desc?: boolean }): Promise<T[]>;
  /** Fails with a conflict if the id exists. */
  insert(doc: T): Promise<T>;
  /** Compare-and-swap on `rev`: fails with a conflict if the stored rev is not `expectedRev`. */
  update(doc: T, expectedRev: number): Promise<T>;
  /** Insert or replace, no rev check. For derived records (rankings). */
  upsert(doc: T): Promise<T>;
}

export type NewEvent = Omit<Event, "seq">;

export interface EventLog {
  append(e: NewEvent): Promise<Event>;
  list(q: { after?: number; subjectId?: string; type?: string; limit?: number }): Promise<Event[]>;
  /** Called for each event after its transaction commits. Returns an unsubscribe function. */
  subscribe(fn: (e: Event) => void): () => void;
}

export interface Storage {
  collection<T extends Doc>(name: CollectionName): Collection<T>;
  readonly events: EventLog;
  /** Run `fn` atomically. Nested calls join the outer transaction. */
  transaction<R>(fn: () => Promise<R>): Promise<R>;
  close(): void;
}
