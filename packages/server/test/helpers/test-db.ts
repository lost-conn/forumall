/**
 * Throwaway databases for tests. A test's database does not outlive it, so
 * waiting for the disk to make each commit durable protects nothing, and a
 * fresh one makes over forty commits (one per migration): on a busy disk that
 * alone used up the test's time. Everything else is as `openDb` sets it up.
 */
import { type Db, openDb } from "../../src/db/index.ts";

/** `openDb`, without an fsync per commit. */
export function openTestDb(dbPath: string): Db {
  const db = openDb(dbPath);
  db.sqlite.exec("PRAGMA synchronous = OFF;");
  return db;
}
