/**
 * The lock that lets one server process at a time use a control socket's directory.
 * Whether a socket's owner still runs cannot be told by connecting to it (see
 * `probeSocket`); this lock can, as the system releases it when the process ends,
 * however it ends. It is SQLite's lock of an empty database (Bun has no file locks
 * of its own). It holds on the file systems on which the provider's database is safe
 * too, and while nobody deletes the lock file.
 */
import { Database, SQLiteError } from "bun:sqlite";

export interface SocketLock {
  release(): void;
}

/** Take the lock `file`. Throws when another process has it, or it cannot be taken. */
export function takeSocketLock(file: string): SocketLock {
  const db = new Database(file, { create: true });
  try {
    // No journal file, and no waiting for the holder.
    db.exec("PRAGMA journal_mode = MEMORY");
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    if (err instanceof SQLiteError && err.code === "SQLITE_BUSY") {
      throw new Error(
        `another running server has ${file}; restart this one once that one has ended`,
      );
    }
    throw new Error(`${file} cannot be locked`, { cause: err });
  }
  // Closing undoes the transaction, which wrote nothing.
  return { release: () => db.close() };
}
