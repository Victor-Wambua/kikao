/**
 * The slice of Node's `node:sqlite` that packages/server/src/db.ts uses, backed by sql.js
 * (SQLite compiled to WebAssembly). The server's own Repo class runs on top of it unchanged.
 * Call `provideSqlJs` once, after sql.js has loaded, before the first `new Repo(':memory:')`.
 */
import type { Database, SqlJsStatic, SqlValue } from 'sql.js';

let SQL: SqlJsStatic | null = null;

export function provideSqlJs(lib: SqlJsStatic): void {
  SQL = lib;
}

type Param = string | number | bigint | null | undefined;
type Row = Record<string, SqlValue>;

const bindable = (params: Param[]): SqlValue[] =>
  params.map((p) => (p === undefined ? null : typeof p === 'bigint' ? Number(p) : p));

export class StatementSync {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
  ) {}

  private rows(params: Param[], limit: number): Row[] {
    const stmt = this.db.prepare(this.sql);
    try {
      stmt.bind(bindable(params));
      const out: Row[] = [];
      while (out.length < limit && stmt.step()) out.push(stmt.getAsObject());
      return out;
    } finally {
      stmt.free();
    }
  }

  get(...params: Param[]): Row | undefined {
    return this.rows(params, 1)[0];
  }

  all(...params: Param[]): Row[] {
    return this.rows(params, Infinity);
  }

  run(...params: Param[]): { changes: number; lastInsertRowid: number } {
    this.db.run(this.sql, bindable(params));
    return { changes: this.db.getRowsModified(), lastInsertRowid: 0 };
  }
}

export class DatabaseSync {
  private readonly db: Database;

  constructor(path: string) {
    if (!SQL) throw new Error('sql.js has not been provided yet');
    if (path !== ':memory:') throw new Error('demo shim: only in-memory databases');
    this.db = new SQL.Database();
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(this.db, sql);
  }

  close(): void {
    this.db.close();
  }
}

/** What `process.getBuiltinModule('node:sqlite')` returns inside the demo bundle. */
export const sqliteModule = { DatabaseSync, StatementSync };
