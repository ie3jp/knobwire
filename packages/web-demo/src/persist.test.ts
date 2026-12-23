import initSqlJs from "sql.js";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Saver, load, setAside, type FileStore } from "./persist.js";
import Database, { useSqlJs } from "./shims/sqlite.js";

beforeAll(async () => useSqlJs(await initSqlJs()));

let files: Map<string, Uint8Array>;
let puts: string[];
let store: FileStore;
beforeEach(() => {
  files = new Map();
  puts = [];
  store = {
    get: async (n) => files.get(n),
    put: async (n, b) => void (puts.push(n), files.set(n, b)),
    clear: async () => files.clear(),
  };
});

const open = (name: string) => {
  const db = new Database(name);
  db.pragma("foreign_keys = ON");
  db.exec(`CREATE TABLE IF NOT EXISTS cap (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS series (cap TEXT REFERENCES cap(id) ON DELETE CASCADE, v BLOB)`);
  return db;
};
const count = (db: Database, t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("saved data", () => {
  it("is there after a reload", async () => {
    const db = open("a.db");
    db.prepare("INSERT INTO cap VALUES (?)").run("c1");
    db.prepare("INSERT INTO series VALUES (?, ?)").run("c1", new Uint8Array([1, 2, 3]));
    await new Saver(store).save();
    await load(store, ["a.db"]);
    const again = open("a.db");
    expect(count(again, "cap")).toBe(1);
    expect([...(again.prepare("SELECT v FROM series").get() as { v: Uint8Array }).v]).toEqual([1, 2, 3]);
  });

  it("saving keeps foreign keys on, so deleting a record deletes its samples", async () => {
    const db = open("b.db");
    db.prepare("INSERT INTO cap VALUES (?)").run("c1");
    db.prepare("INSERT INTO series VALUES (?, ?)").run("c1", new Uint8Array([1]));
    await new Saver(store).save();
    db.prepare("DELETE FROM cap").run();
    expect(count(db, "series")).toBe(0);
  });

  it("writes only databases that changed, and never :memory:", async () => {
    const c = open("c.db");
    open(":memory:");
    const s = new Saver(store);
    await s.save(true);
    expect(puts).toContain("c.db");
    expect(puts).not.toContain(":memory:");
    puts.length = 0;
    await s.save(true);
    expect(puts).toEqual([]);
    c.prepare("INSERT INTO cap VALUES (?)").run("x");
    await s.save(true);
    expect(puts).toEqual(["c.db"]);
  });

  it("does not export in the middle of a transaction, which would end it", () => {
    const d = open("d.db");
    d.transaction(() => expect(d.export()).toBeNull())();
    expect(d.export()).not.toBeNull();
  });

  it("a failed save is tried again", async () => {
    open("e.db");
    const s = new Saver(store);
    const put = store.put;
    store.put = async () => Promise.reject(new Error("quota"));
    await expect(s.save(true)).rejects.toThrow("quota");
    store.put = put;
    await s.save(true);
    expect(puts).toContain("e.db");
  });

  it("after clear() nothing is saved again", async () => {
    const f = open("f.db");
    const s = new Saver(store);
    await s.save(true);
    await s.clear();
    f.prepare("INSERT INTO cap VALUES (?)").run("x");
    await s.save(true);
    expect(files.size).toBe(0);
  });

  it("a damaged file is kept under another name and the page starts empty", async () => {
    files.set("g.db", new TextEncoder().encode("not a database, but long enough to have a header".repeat(20)));
    await load(store, ["g.db"]);
    expect(() => open("g.db")).toThrow();
    await setAside(store, ["g.db"]);
    expect(files.has("g.db.unreadable")).toBe(true);
    expect(count(open("g.db"), "cap")).toBe(0);
  });
});
