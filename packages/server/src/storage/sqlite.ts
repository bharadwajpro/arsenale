import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Event } from "@arsenale/spec";
import { conflict } from "../errors";
import type { Collection, CollectionName, Doc, EventLog, Filter, NewEvent, Storage } from "./types";

const FIELD = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/**
 * SQLite adapter: one JSON document table plus an append-only event table.
 * Writes are serialised through a lock so an async transaction is never interleaved with another.
 */
export class SqliteStorage implements Storage {
  private db: Database;
  private tx = new AsyncLocalStorage<{ events: Event[] }>();
  private lock: Promise<void> = Promise.resolve();
  private listeners = new Set<(e: Event) => void>();
  readonly events: EventLog;

  constructor(path = ":memory:") {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS docs (
        collection TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL,
        actor TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_subject ON events (subject_id, seq);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');
    `);
    this.events = this.eventLog();
  }

  collection<T extends Doc>(name: CollectionName): Collection<T> {
    const db = this.db;
    const parse = (row: { data: string } | null) => (row ? (JSON.parse(row.data) as T) : undefined);
    return {
      get: async (id) => parse(db.query("SELECT data FROM docs WHERE collection = ? AND id = ?").get(name, id) as { data: string } | null),
      list: async (filter: Filter = {}, opts = {}) => {
        const where = ["collection = ?"];
        const args: (string | number | null)[] = [name];
        for (const [k, v] of Object.entries(filter)) {
          if (!FIELD.test(k)) throw new Error(`bad filter field ${k}`);
          if (v === null) where.push(`json_extract(data, '$.${k}') IS NULL`);
          else {
            where.push(`json_extract(data, '$.${k}') = ?`);
            args.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
          }
        }
        if (opts.afterId) {
          where.push(opts.desc ? "id < ?" : "id > ?");
          args.push(opts.afterId);
        }
        const sql = `SELECT data FROM docs WHERE ${where.join(" AND ")} ORDER BY id ${opts.desc ? "DESC" : "ASC"}${opts.limit ? ` LIMIT ${Math.floor(opts.limit)}` : ""}`;
        return (db.query(sql).all(...args) as { data: string }[]).map((r) => JSON.parse(r.data) as T);
      },
      insert: async (doc) => {
        try {
          db.query("INSERT INTO docs (collection, id, rev, data) VALUES (?, ?, ?, ?)").run(name, doc.id, doc.rev ?? 1, JSON.stringify(doc));
        } catch (e) {
          if (String(e).includes("UNIQUE")) throw conflict(`${name} ${doc.id} already exists`);
          throw e;
        }
        return doc;
      },
      update: async (doc, expectedRev) => {
        const res = db
          .query("UPDATE docs SET rev = ?, data = ? WHERE collection = ? AND id = ? AND rev = ?")
          .run(doc.rev ?? expectedRev + 1, JSON.stringify(doc), name, doc.id, expectedRev);
        if (res.changes === 0) {
          const cur = db.query("SELECT rev FROM docs WHERE collection = ? AND id = ?").get(name, doc.id) as { rev: number } | null;
          throw conflict(cur ? `${name} ${doc.id} has changed (rev ${cur.rev}, expected ${expectedRev}); read it again and retry` : `${name} ${doc.id} does not exist`);
        }
        return doc;
      },
      upsert: async (doc) => {
        db.query("INSERT INTO docs (collection, id, rev, data) VALUES (?, ?, ?, ?) ON CONFLICT (collection, id) DO UPDATE SET rev = excluded.rev, data = excluded.data").run(
          name,
          doc.id,
          doc.rev ?? 1,
          JSON.stringify(doc),
        );
        return doc;
      },
    };
  }

  private eventLog(): EventLog {
    const db = this.db;
    const toEvent = (r: any): Event => ({
      seq: r.seq,
      at: r.at,
      type: r.type,
      actor: JSON.parse(r.actor),
      subject: { type: r.subject_type, id: r.subject_id },
      data: JSON.parse(r.data),
    });
    return {
      append: async (e: NewEvent) => {
        const res = db
          .query("INSERT INTO events (at, type, actor, subject_type, subject_id, data) VALUES (?, ?, ?, ?, ?, ?)")
          .run(e.at, e.type, JSON.stringify(e.actor), e.subject.type, e.subject.id, JSON.stringify(e.data ?? {}));
        const event: Event = { ...e, data: e.data ?? {}, seq: Number(res.lastInsertRowid) };
        const ctx = this.tx.getStore();
        if (ctx) ctx.events.push(event);
        else this.publish([event]);
        return event;
      },
      list: async ({ after = 0, subjectId, type, limit = 100 }) => {
        const where = ["seq > ?"];
        const args: (string | number)[] = [after];
        if (subjectId) where.push("subject_id = ?"), args.push(subjectId);
        if (type) where.push(type.endsWith(".*") ? "type LIKE ?" : "type = ?"), args.push(type.endsWith(".*") ? `${type.slice(0, -1)}%` : type);
        const rows = db.query(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ${Math.min(Math.floor(limit), 1000)}`).all(...args);
        return rows.map(toEvent);
      },
      subscribe: (fn) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
    };
  }

  private publish(events: Event[]) {
    for (const e of events) for (const fn of this.listeners) fn(e);
  }

  async transaction<R>(fn: () => Promise<R>): Promise<R> {
    if (this.tx.getStore()) return fn(); // nested: join the outer transaction
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((r) => (release = r));
    await prev;
    const ctx = { events: [] as Event[] };
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = await this.tx.run(ctx, fn);
      this.db.exec("COMMIT");
      this.publish(ctx.events);
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      release();
    }
  }

  close() {
    this.db.close();
  }
}
