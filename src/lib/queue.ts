import type { HookExtensionContext } from '@directus/types';
import type { RuleName } from './formats';

/**
 * Where uploads waiting to be converted are kept, so a restart of Directus loses none of them.
 *
 * In Directus this is a small table in its own database, `converter_studio_uploads`, made the
 * first time the upload hook starts: one row a file, removed when its conversion ends. It is a
 * plain table, not a Directus collection: a collection would count towards the collections a
 * Directus 12 license allows (25 on the free Core license), and its rows would get activity and
 * revisions. Directus shows such a table in the Data Model as not configured; it can be left so.
 *
 * Several Directus instances can share it: an instance takes a row for a while (a lease it keeps
 * renewing while it works) before converting the file, so two instances never convert the same
 * upload, and the uploads of an instance that stopped are taken over once its lease runs out.
 *
 * Each row also keeps how far the conversion got: the Converter Studio upload, the conversion it
 * started (already paid for) and the original kept for it, so the conversion is picked up where it
 * stopped instead of being started (and paid for) again.
 */

export const QUEUE_TABLE = 'converter_studio_uploads';

/** Directus's database connection (knex), as extensions get it. */
export type Database = HookExtensionContext['database'];

/** How far a conversion got, kept so it can be picked up after a restart. */
export interface ConvertProgress {
  /** The version (`uploaded_on` and size) of the file the Converter Studio upload was made from. */
  version: string | null;
  /** The Converter Studio upload, once all of it arrived. */
  uploadId: string | null;
  /** The conversion started from it (the credits are spent once it exists). */
  conversionId: string | null;
  /** The original kept as a file of its own before the file is replaced. */
  original: string | null;
}

export const NO_PROGRESS: ConvertProgress = {
  version: null,
  uploadId: null,
  conversionId: null,
  original: null,
};

export interface PendingUpload extends ConvertProgress {
  /** The Directus file. */
  file: string;
  rule: RuleName;
  fileName: string | null;
  /** The user who uploaded it, to tell them when it could not be converted. */
  user: string | null;
  /** Tries that ended in a passing error (busy, unreachable). */
  attempts: number;
  /** Not to be tried before this time (ms). */
  runAfter: number;
  queuedAt: number;
}

export type NewPendingUpload = Pick<PendingUpload, 'file' | 'rule' | 'fileName' | 'user'> & {
  queuedAt: number;
};

export interface UploadQueueStore {
  /** Keeps a new upload to convert; `false` when that file is waiting already. */
  add(upload: NewPendingUpload): Promise<boolean>;
  /**
   * Takes a waiting upload to work on until `until`, unless another worker holds it. Returns the
   * upload, or `null` when it is held elsewhere or gone (converted, or its file deleted).
   */
  claim(file: string, owner: string, until: number, now: number): Promise<PendingUpload | null>;
  /** Keeps holding these uploads until `until`. */
  extend(files: readonly string[], owner: string, until: number): Promise<void>;
  /** Saves how far the conversion got. */
  progress(file: string, progress: ConvertProgress): Promise<void>;
  /** Lets go of an upload, to be tried again from `runAfter` on. */
  release(
    file: string,
    owner: string,
    retry: { attempts: number; runAfter: number },
  ): Promise<void>;
  /** Forgets an upload (converted, given up, or its file deleted). */
  remove(file: string): Promise<void>;
  /** Waiting uploads nobody holds that may be tried now, oldest first. */
  due(now: number, limit: number): Promise<PendingUpload[]>;
}

/** In memory: what the extension used before it kept uploads in the database (and the tests). */
export class MemoryUploadQueue implements UploadQueueStore {
  readonly rows = new Map<
    string,
    PendingUpload & { claimedBy: string | null; claimedUntil: number | null }
  >();

  async add(upload: NewPendingUpload): Promise<boolean> {
    if (this.rows.has(upload.file)) return false;
    this.rows.set(upload.file, {
      ...NO_PROGRESS,
      ...upload,
      attempts: 0,
      runAfter: 0,
      claimedBy: null,
      claimedUntil: null,
    });
    return true;
  }

  async claim(file: string, owner: string, until: number, now: number) {
    const row = this.rows.get(file);
    if (!row || (row.claimedUntil !== null && row.claimedUntil >= now)) return null;
    row.claimedBy = owner;
    row.claimedUntil = until;
    return pending(row);
  }

  async extend(files: readonly string[], owner: string, until: number) {
    for (const file of files) {
      const row = this.rows.get(file);
      if (row?.claimedBy === owner) row.claimedUntil = until;
    }
  }

  async progress(file: string, progress: ConvertProgress) {
    const row = this.rows.get(file);
    if (row) Object.assign(row, progress);
  }

  async release(file: string, owner: string, retry: { attempts: number; runAfter: number }) {
    const row = this.rows.get(file);
    if (row?.claimedBy !== owner) return;
    Object.assign(row, retry, { claimedBy: null, claimedUntil: null });
  }

  async remove(file: string) {
    this.rows.delete(file);
  }

  async due(now: number, limit: number) {
    return [...this.rows.values()]
      .filter((row) => row.runAfter <= now && (row.claimedUntil === null || row.claimedUntil < now))
      .sort((a, b) => a.queuedAt - b.queuedAt)
      .slice(0, limit)
      .map(pending);
  }
}

const pending = (row: PendingUpload): PendingUpload => ({
  file: row.file,
  rule: row.rule,
  fileName: row.fileName,
  user: row.user,
  attempts: row.attempts,
  runAfter: row.runAfter,
  queuedAt: row.queuedAt,
  version: row.version,
  uploadId: row.uploadId,
  conversionId: row.conversionId,
  original: row.original,
});

/** The columns of `converter_studio_uploads` (times are milliseconds since 1970). */
interface Row {
  file: string;
  rule: string;
  file_name: string | null;
  user_id: string | null;
  attempts: number | string | null;
  run_after: number | string | null;
  claimed_by: string | null;
  claimed_until: number | string | null;
  file_version: string | null;
  upload_id: string | null;
  conversion_id: string | null;
  original_id: string | null;
  queued_at: number | string | null;
}

// PostgreSQL returns big integers as strings.
const num = (value: number | string | null | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);

const fromRow = (row: Row): PendingUpload => ({
  file: String(row.file),
  rule: row.rule as RuleName,
  fileName: row.file_name ?? null,
  user: row.user_id ?? null,
  attempts: num(row.attempts),
  runAfter: num(row.run_after),
  queuedAt: num(row.queued_at),
  version: row.file_version ?? null,
  uploadId: row.upload_id ?? null,
  conversionId: row.conversion_id ?? null,
  original: row.original_id ?? null,
});

/** In the database Directus uses (any of its databases: the queries are plain knex). */
export class DatabaseUploadQueue implements UploadQueueStore {
  constructor(private readonly db: Database) {}

  private table() {
    return this.db<Row>(QUEUE_TABLE);
  }

  async add(upload: NewPendingUpload): Promise<boolean> {
    try {
      await this.table().insert({
        file: upload.file,
        rule: upload.rule,
        file_name: upload.fileName?.slice(0, 255) ?? null,
        user_id: upload.user,
        attempts: 0,
        run_after: 0,
        claimed_by: null,
        claimed_until: null,
        file_version: null,
        upload_id: null,
        conversion_id: null,
        original_id: null,
        queued_at: upload.queuedAt,
      });
      return true;
    } catch (error) {
      // The same file waiting already (a key conflict); any other trouble is reported.
      if (await this.table().where({ file: upload.file }).first('file')) return false;
      throw error;
    }
  }

  async claim(file: string, owner: string, until: number, now: number) {
    // One statement, so two instances never both take it.
    const taken = await this.table()
      .where({ file })
      .andWhere((free) => free.whereNull('claimed_until').orWhere('claimed_until', '<', now))
      .update({ claimed_by: owner, claimed_until: until });
    if (!taken) return null;
    const row = await this.table().where({ file, claimed_by: owner }).first();
    return row ? fromRow(row as Row) : null;
  }

  async extend(files: readonly string[], owner: string, until: number) {
    if (files.length === 0) return;
    await this.table()
      .whereIn('file', [...files])
      .andWhere({ claimed_by: owner })
      .update({ claimed_until: until });
  }

  async progress(file: string, progress: ConvertProgress) {
    await this.table().where({ file }).update({
      file_version: progress.version,
      upload_id: progress.uploadId,
      conversion_id: progress.conversionId,
      original_id: progress.original,
    });
  }

  async release(file: string, owner: string, retry: { attempts: number; runAfter: number }) {
    await this.table().where({ file, claimed_by: owner }).update({
      attempts: retry.attempts,
      run_after: retry.runAfter,
      claimed_by: null,
      claimed_until: null,
    });
  }

  async remove(file: string) {
    await this.table().where({ file }).delete();
  }

  async due(now: number, limit: number) {
    const rows = await this.table()
      .where('run_after', '<=', now)
      .andWhere((free) => free.whereNull('claimed_until').orWhere('claimed_until', '<', now))
      .orderBy('queued_at')
      .limit(limit);
    return (rows as Row[]).map(fromRow);
  }
}

/**
 * Makes the table unless it exists. Two instances starting at once may both try: the one that
 * loses finds the table made by the other.
 */
export async function prepareQueueTable(db: Database): Promise<void> {
  if (await db.schema.hasTable(QUEUE_TABLE)) return;
  try {
    await db.schema.createTable(QUEUE_TABLE, (table) => {
      table.string('file', 36).primary();
      table.string('rule', 16).notNullable();
      table.string('file_name', 255).nullable();
      table.string('user_id', 36).nullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.bigInteger('run_after').notNullable().defaultTo(0);
      table.string('claimed_by', 64).nullable();
      table.bigInteger('claimed_until').nullable();
      table.string('file_version', 100).nullable();
      table.string('upload_id', 64).nullable();
      table.string('conversion_id', 64).nullable();
      table.string('original_id', 36).nullable();
      table.bigInteger('queued_at').notNullable().defaultTo(0);
    });
  } catch (error) {
    if (!(await db.schema.hasTable(QUEUE_TABLE))) throw error;
  }
}
