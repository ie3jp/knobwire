/**
 * better-sqlite3 on top of sql.js (SQLite compiled to WebAssembly), only the API the Hub uses:
 * prepare().run/get/all with positional parameters, exec, pragma, transaction. Databases live in memory; those with a
 * file name can be loaded from and exported to bytes (persist.ts).
 */
import { Buffer } from "buffer";
import type { Database as SqlDb, SqlJsStatic, SqlValue } from "sql.js";

let SQL: SqlJsStatic | null = null;
/** Call once (await) before any Hub module creates a database. */
export function useSqlJs(s: SqlJsStatic): void {
  SQL = s;
}

const saved = new Map<string, Uint8Array>();
const opened = new Map<string, Database>();
/** The bytes a named database starts from. Call before the Hub opens it. */
export function preload(name: string, bytes: Uint8Array): void {
  saved.set(name, bytes);
}
/** The open databases that have a file name. */
export const named = (): ReadonlyMap<string, Database> => opened;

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
    private readonly wrote: () => void,
  ) {}
  private bindArgs(args: unknown[]): SqlValue[] {
    const flat = args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    return flat.map(norm);
  }
  run(...args: unknown[]) {
    this.db.run(this.sql, this.bindArgs(args));
    const changes = this.db.getRowsModified();
    if (changes > 0) this.wrote();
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
  /** goes up with every write, so persist.ts can tell what needs saving */
  version = 0;
  private readonly pragmas = new Set<string>();
  constructor(path?: string) {
    if (!SQL) throw new Error("sql.js is not loaded yet");
    const name = path && path !== ":memory:" ? path : null;
    this.db = new SQL.Database(name ? saved.get(name) : undefined);
    if (name) opened.set(name, this);
  }
  /** The database as a SQLite file; null inside a transaction. */
  export(): Uint8Array | null {
    if (this.depth > 0) return null;
    const bytes = this.db.export();
    // sql.js closes and reopens the database to export it, which resets connection settings
    for (const p of this.pragmas) this.db.exec(`PRAGMA ${p}`);
    return bytes;
  }
  prepare(sql: string): Statement {
    return new Statement(this.db, sql, () => void this.version++);
  }
  exec(sql: string): this {
    this.db.exec(sql);
    this.version++;
    return this;
  }
  pragma(src: string, opts?: { simple?: boolean }): unknown {
    if (/journal_mode|synchronous/i.test(src)) return opts?.simple ? "memory" : [];
    if (/^foreign_keys\s*=/i.test(src)) this.pragmas.add(src);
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
