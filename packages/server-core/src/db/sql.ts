/**
 * Minimal async SQL surface the repositories are written against. Cloudflare
 * D1 is the only production executor; tests drive the same interface with a
 * better-sqlite3 database behind a D1-shaped binding. Statements use
 * positional `?` parameters only.
 */
export type SqlRow = Record<string, unknown>;

export interface SqlBatchStatement {
  sql: string;
  params?: readonly unknown[];
}

export interface SqlRunResult {
  changes: number;
}

export interface SqliteStatement {
  run(...params: unknown[]): Promise<SqlRunResult> | SqlRunResult;
  get(...params: unknown[]): Promise<SqlRow | undefined> | SqlRow | undefined;
  all(...params: unknown[]): Promise<SqlRow[]> | SqlRow[];
}

export interface SqlExecutor {
  prepare(sql: string): SqliteStatement;
  batch(statements: readonly SqlBatchStatement[]): Promise<void>;
  transaction<T>(operation: () => Promise<T> | T): Promise<T>;
}

export interface SongbookDatabaseBase {
  sqlite: SqlExecutor;
  close: () => void;
}
