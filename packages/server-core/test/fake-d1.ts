import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { openD1Database, type D1DatabaseLike, type D1PreparedStatementLike, type D1SongbookDatabase } from "../src/db/d1.js";

const migrationsDir = fileURLToPath(new URL("../../../apps/worker/migrations/", import.meta.url));
/** Every D1 migration production has run, applied in order. */
export const initSql = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()
  .map((file) => readFileSync(join(migrationsDir, file), "utf8")).join("\n");

/**
 * A D1 binding backed by better-sqlite3, so the storage code can be tested
 * without a Workers runtime. The database is reached only through the D1
 * binding shape, so anything the D1 executor cannot express fails here the way
 * it would on Cloudflare. Foreign keys are switched on because D1 enforces
 * them and better-sqlite3 does not by default. run() reports changes the way
 * D1 does, counting rows a trigger changed.
 */
export function fakeD1(schemaSql: string = initSql): D1DatabaseLike & { raw: Database.Database } {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(schemaSql);
  const totalChanges = () => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  const entries = new WeakMap<D1PreparedStatementLike, { sql: string; bound: unknown[] }>();
  const statement = (sql: string, bound: unknown[] = []): D1PreparedStatementLike => {
    const self: D1PreparedStatementLike = {
      bind(...values: unknown[]) { return statement(sql, values); },
      async first<T>() { return (db.prepare(sql).get(...(bound as never[])) ?? null) as T | null; },
      async all<T>() { return { results: db.prepare(sql).all(...(bound as never[])) as T[] }; },
      async run() {
        // D1 counts rows changed by triggers too, unlike better-sqlite3.
        const before = totalChanges();
        db.prepare(sql).run(...(bound as never[]));
        return { meta: { changes: totalChanges() - before } };
      }
    };
    entries.set(self, { sql, bound });
    return self;
  };
  const runBatch = db.transaction((statements: D1PreparedStatementLike[]) => statements.map((item) => {
    const entry = entries.get(item);
    if (!entry) throw new Error("Statement does not belong to this D1 instance.");
    const compiled = db.prepare(entry.sql);
    if (compiled.reader) return { results: compiled.all(...(entry.bound as never[])) };
    const before = totalChanges();
    compiled.run(...(entry.bound as never[]));
    return { meta: { changes: totalChanges() - before } };
  }));
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: D1PreparedStatementLike[]) => runBatch(statements),
    raw: db
  };
}

export function openFakeDatabase(): D1SongbookDatabase {
  return openD1Database(fakeD1());
}
