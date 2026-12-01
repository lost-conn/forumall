/**
 * Removal of unreferenced uploads (spec §5.8 *Revocation*). Which uploads are
 * referenced is `db/media-references.ts`; this removes the ones that are not:
 *
 *  - an upload whose last reference has ended, `releaseGraceMs` after the sweep
 *    that first sees it so (one referenced again in the meantime is kept). If
 *    only others have used it (a group's avatar, say), not before it is
 *    `pendingMs` old: nobody else ends the time its owner has to post it;
 *  - a **pending** upload, which nothing has referenced since it was stored,
 *    once it is `pendingMs` (at least 24 hours) old.
 *
 * Never removed: a **remote** upload (`target` set: its uses are on another
 * provider and cannot be seen), a **retained** one (from before references were
 * kept, see migration 0049), and anything referenced now (the foreign key of
 * `media_references` refuses that too). Nothing at all is removed while no
 * authority of this provider is recorded (`media_authorities`). A thumbnail shares its parent's fate:
 * it is never removed on its own while the parent exists, and goes with it,
 * unless something uses the thumbnail itself.
 *
 * The rows are checked and deleted in one synchronous transaction. A message
 * create, an edit and an avatar change check an upload and store the reference
 * without yielding either, so neither can fall between the other's steps. From
 * then on `GET /api/media/{id}` is a 404 and a message naming it a 400. The
 * blob goes afterwards, from a queue written in the same transaction
 * (`media_removals`): a crash leaves an unreachable file that the next sweep
 * deletes, never a row without its file. Blobs are keyed by upload id, so no
 * two uploads share one even when their bytes are the same.
 */
import type { Db } from "../db/index.ts";
import { countsFor, isReferenced } from "../db/media-references.ts";
import type { StorageBackend } from "./storage.ts";

/** Uploads examined per transaction, so a large backlog yields between them. */
const BATCH_SIZE = 200;

export interface MediaSweeperOptions {
  /** Minimum age of an upload nothing has referenced yet (§5.8: ≥ 24 h), ms. */
  readonly pendingMs: number;
  /** How long an upload outlives its last reference, ms. */
  readonly releaseGraceMs: number;
  /** Clock (epoch millis); the uploads' `createdAt` is compared with it. */
  readonly now?: () => number;
  /** Where a failed blob deletion is reported (default `console.error`). */
  readonly onError?: (message: string, err: unknown) => void;
}

export class MediaSweeper {
  readonly #db: Db;
  readonly #storage: StorageBackend;
  readonly #pendingMs: number;
  readonly #releaseGraceMs: number;
  readonly #now: () => number;
  readonly #onError: (message: string, err: unknown) => void;
  #running: Promise<string[]> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(db: Db, storage: StorageBackend, opts: MediaSweeperOptions) {
    this.#db = db;
    this.#storage = storage;
    this.#pendingMs = opts.pendingMs;
    this.#releaseGraceMs = opts.releaseGraceMs;
    this.#now = opts.now ?? Date.now;
    this.#onError = opts.onError ?? ((message, err) => console.error(message, err));
  }

  /**
   * Remove every upload that is due, then delete the queued blobs. Returns the
   * ids removed. A call during a sweep joins it.
   */
  sweep(): Promise<string[]> {
    this.#running ??= this.#sweep().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** Sweep now and then every `intervalMs`, until {@link stop}. */
  start(intervalMs: number): void {
    if (this.#timer !== undefined) return;
    this.#assertAuthority();
    const run = () => {
      this.sweep().catch((err) => this.#onError("[media] sweep failed:", err));
    };
    this.#timer = setInterval(run, intervalMs);
    run();
  }

  /** Start no further sweep. One under way may be cut off by exit; it is safe. */
  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /**
   * With no authority recorded, no image URL counts as a use, so every avatar
   * and icon would be removed: refuse. (`migrate` records it, if it is given.)
   */
  #assertAuthority(): void {
    if (this.#db.sqlite.query("SELECT 1 FROM media_authorities").get() === null) {
      throw new Error("[media] no authority is recorded for this provider: no upload is removed");
    }
  }

  async #sweep(): Promise<string[]> {
    this.#assertAuthority();
    const removed: string[] = [];
    this.#stampReleased();
    for (;;) {
      const batch = this.#removeBatch();
      removed.push(...batch);
      if (batch.length === 0) break;
      await new Promise((resolve) => setImmediate(resolve)); // let requests in
    }
    await this.#deleteBlobs();
    return removed;
  }

  /**
   * Start the grace period of uploads whose last reference has ended. One
   * stamped in the future (the clock has been set back) starts again now, so
   * that removal does not wait for the clock to catch up.
   */
  #stampReleased(): void {
    this.#db.sqlite
      .query(
        `UPDATE media SET released_at = ?1
          WHERE released = 1 AND (released_at IS NULL OR released_at > ?1)`,
      )
      .run(this.#now());
  }

  /** Remove up to {@link BATCH_SIZE} due uploads and their thumbnails. */
  #removeBatch(): string[] {
    const { sqlite } = this.#db;
    const now = this.#now();
    return sqlite
      .transaction(() => {
        const due = sqlite
          .query<{ id: string; thumbnail_id: string | null }, [number, number, number]>(
            `SELECT m.id, m.thumbnail_id FROM media AS m
              LEFT JOIN media AS t ON t.id = m.thumbnail_id
              WHERE m.target IS NULL AND m.retained = 0
                AND CASE m.released
                      WHEN 1 THEN m.released_at <= ?1
                        AND (m.owner_used = 1 OR m.created_at <= ?2)
                      ELSE m.created_at <= ?2
                    END
                AND NOT ${isReferenced("m")}
                AND NOT EXISTS (SELECT 1 FROM media AS p WHERE p.thumbnail_id = m.id)
                AND (t.id IS NULL OR t.retained = 0)
              LIMIT ?3`,
          )
          .all(now - this.#releaseGraceMs, now - this.#pendingMs, BATCH_SIZE);
        const removed: string[] = [];
        for (const { id, thumbnail_id } of due) {
          if (this.#removeUnreferenced(id)) removed.push(id);
          // Used on its own, the thumbnail lives on as an upload of its own.
          if (thumbnail_id !== null && this.#removeUnreferenced(thumbnail_id)) {
            removed.push(thumbnail_id);
          }
        }
        const queue = sqlite.query("INSERT INTO media_removals (id, removed_at) VALUES (?, ?)");
        for (const id of removed) queue.run(id, now);
        return removed;
      })
      .immediate();
  }

  /** Delete upload `id`'s row unless it is referenced; whether it was deleted. */
  #removeUnreferenced(id: string): boolean {
    const { sqlite } = this.#db;
    // Uses by others that count for nothing must not hold it (the foreign key).
    sqlite
      .query(
        `DELETE FROM media_references AS r WHERE r.media_id = ?1
          AND NOT EXISTS (SELECT 1 FROM media AS m WHERE m.id = ?1 AND ${countsFor("r", "m")})`,
      )
      .run(id);
    return (
      sqlite
        .query(`DELETE FROM media AS m WHERE m.id = ? AND NOT ${isReferenced("m")} RETURNING id`)
        .get(id) !== null
    );
  }

  /** Delete the queued blobs; one that fails stays queued for the next sweep. */
  async #deleteBlobs(): Promise<void> {
    const { sqlite } = this.#db;
    const queued = sqlite.query<{ id: string }, []>("SELECT id FROM media_removals").all();
    const deleted: string[] = [];
    for (const { id } of queued) {
      try {
        await this.#storage.delete(id);
      } catch (err) {
        this.#onError(`[media] could not delete the blob of removed upload ${id}:`, err);
        continue;
      }
      deleted.push(id);
    }
    if (deleted.length === 0) return;
    sqlite
      .query("DELETE FROM media_removals WHERE id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(deleted));
  }
}
