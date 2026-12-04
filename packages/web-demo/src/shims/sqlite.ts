/**
 * better-sqlite3 on top of sql.js (SQLite compiled to WebAssembly), only the API the Hub uses:
 * prepare().run/get/all with positional parameters, exec, pragma, transaction. In-memory only.
 */
import { Buffer } from "buffer";
import type { Database as SqlDb, SqlJsStatic, SqlValue } from "sql.js";

let SQL: SqlJsStatic | null = null;
/** Call once (await) before any Hub module creates a database. */
export function useSqlJs(s: SqlJsStatic): void {
  SQL = s;
}

type Row = Record<string, unknown>;
const norm = (v: unknown): SqlValue => {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return Number(v);
  return v as SqlValue;
};
const fixRow = (r: Row): Row => {
  for (const k in r) if (r[k] instanceof Uint8Array) r[k] = Buffer.from(r[k] as Uint8Array);
  return r;
};

class Statement {
  constructor(
    private readonly db: SqlDb,
    private readonly sql: string,
  ) {}
  private bindArgs(args: unknown[]): SqlValue[] {
    const flat = args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    return flat.map(norm);
  }
  run(...args: unknown[]) {
    this.db.run(this.sql, this.bindArgs(args));
    const changes = this.db.getRowsModified();
    const id = this.db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0] ?? 0;
    return { changes, lastInsertRowid: Number(id) };
  }
  all(...args: unknown[]): Row[] {
    const st = this.db.prepare(this.sql);
    try {
      st.bind(this.bindArgs(args));
      const rows: Row[] = [];
      while (st.step()) rows.push(fixRow(st.getAsObject() as Row));
      return rows;
    } finally {
      st.free();
    }
  }
  get(...args: unknown[]): Row | undefined {
    const st = this.db.prepare(this.sql);
    try {
      st.bind(this.bindArgs(args));
      return st.step() ? fixRow(st.getAsObject() as Row) : undefined;
    } finally {
      st.free();
    }
  }
}

export default class Database {
  private readonly db: SqlDb;
  private depth = 0;
  constructor(_path?: string) {
    if (!SQL) throw new Error("sql.js is not loaded yet");
    this.db = new SQL.Database();
  }
  prepare(sql: string): Statement {
    return new Statement(this.db, sql);
  }
  exec(sql: string): this {
    this.db.exec(sql);
    return this;
  }
  pragma(src: string, opts?: { simple?: boolean }): unknown {
    if (/journal_mode|synchronous/i.test(src)) return opts?.simple ? "memory" : [];
    const res = this.db.exec(`PRAGMA ${src}`);
    const cols = res[0]?.columns ?? [];
    const rows = (res[0]?.values ?? []).map((v) => Object.fromEntries(cols.map((c, i) => [c, v[i]])));
    return opts?.simple ? res[0]?.values[0]?.[0] : rows;
  }
  transaction<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
    return (...a: A) => {
      const sp = `sp${this.depth}`;
      this.db.exec(this.depth === 0 ? "BEGIN" : `SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const r = fn(...a);
        this.depth--;
        this.db.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${sp}`);
        return r;
      } catch (e) {
        this.depth--;
        this.db.exec(this.depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      }
    };
  }
  close(): void {
    this.db.close();
  }
}
