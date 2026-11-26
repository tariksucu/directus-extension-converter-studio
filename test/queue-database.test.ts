import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DatabaseUploadQueue,
  QUEUE_TABLE,
  prepareQueueTable,
  type Database,
} from '../src/lib/queue';

/**
 * The queue table in a real database, through knex as Directus gives it to extensions. Needs a
 * folder of Node modules with `knex` and the database drivers (a Directus project's
 * node_modules has them), so it is skipped unless one is given:
 *
 *   CONVERTER_STUDIO_TEST_DB_MODULES=/path/to/directus-project/node_modules npm test
 *
 * SQLite always; PostgreSQL too with CONVERTER_STUDIO_TEST_PG_URL (an empty database to use).
 */

const modules = process.env['CONVERTER_STUDIO_TEST_DB_MODULES'];
const load = modules ? createRequire(join(modules, 'noop.js')) : null;

type Make = () => { db: Database; done: () => Promise<void> };
const databases: Array<[string, Make]> = [];
if (load) {
  const knex = load('knex') as (config: unknown) => Database;
  databases.push([
    'SQLite',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cs-queue-'));
      const db = knex({
        client: 'sqlite3',
        connection: { filename: join(dir, 'queue.db') },
        useNullAsDefault: true,
      });
      return { db, done: async () => (await db.destroy(), rmSync(dir, { recursive: true })) };
    },
  ]);
  const pg = process.env['CONVERTER_STUDIO_TEST_PG_URL'];
  if (pg)
    databases.push([
      'PostgreSQL',
      () => {
        const db = knex({ client: 'pg', connection: pg });
        return {
          db,
          done: async () => (await db.schema.dropTableIfExists(QUEUE_TABLE), await db.destroy()),
        };
      },
    ]);
}

if (databases.length === 0)
  describe.skip('DatabaseUploadQueue (set CONVERTER_STUDIO_TEST_DB_MODULES)', () => {
    it('needs a database', () => {});
  });

describe.each(databases)('DatabaseUploadQueue on %s', (_, make) => {
  const { db, done } = make();
  afterAll(done);
  const queue = new DatabaseUploadQueue(db);
  const upload = (file: string, queuedAt: number) => ({
    file,
    rule: 'video' as const,
    fileName: `${file}.mov`,
    user: 'user-1',
    queuedAt,
  });

  it('makes its table once, even when two instances start at the same time', async () => {
    await db.schema.dropTableIfExists(QUEUE_TABLE);
    await Promise.all([prepareQueueTable(db), prepareQueueTable(db)]);
    await prepareQueueTable(db);
    expect(await db.schema.hasTable(QUEUE_TABLE)).toBe(true);
  });

  it('keeps one row a file', async () => {
    expect(await queue.add(upload('f1', 2))).toBe(true);
    expect(await queue.add(upload('f1', 3))).toBe(false);
    expect(await queue.add(upload('f2', 1))).toBe(true);
    const due = await queue.due(10, 10);
    expect(due.map((row) => row.file)).toEqual(['f2', 'f1']);
    expect(due[1]).toMatchObject({
      file: 'f1',
      rule: 'video',
      fileName: 'f1.mov',
      user: 'user-1',
      attempts: 0,
      runAfter: 0,
      queuedAt: 2,
      uploadId: null,
      conversionId: null,
    });
  });

  it('lets one holder take a file until its hold runs out', async () => {
    const results = await Promise.all([
      queue.claim('f1', 'a', 1000, 10),
      queue.claim('f1', 'b', 1000, 10),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const holder = results[0] ? 'a' : 'b';
    expect(await queue.claim('f1', 'c', 2000, 999)).toBeNull();
    expect((await queue.due(999, 10)).map((row) => row.file)).toEqual(['f2']);
    await queue.extend(['f1'], holder, 5000);
    expect(await queue.claim('f1', 'c', 6000, 1500)).toBeNull();
    // The holder stopped: its hold runs out, someone else takes it over.
    expect(await queue.claim('f1', 'c', 9000, 5001)).toMatchObject({ file: 'f1' });
  });

  it('keeps how far a conversion got, and lets go for a retry', async () => {
    await queue.progress('f1', {
      version: '1764100000000|123',
      uploadId: 'up_1',
      conversionId: 'up_1',
      original: 'orig-1',
    });
    await queue.release('f1', 'someone else', { attempts: 9, runAfter: 1 });
    expect((await queue.due(8999, 10)).map((row) => row.file)).toEqual(['f2']);
    await queue.release('f1', 'c', { attempts: 1, runAfter: 20_000 });
    expect((await queue.due(19_999, 10)).map((row) => row.file)).toEqual(['f2']);
    const row = (await queue.due(20_000, 10)).find((r) => r.file === 'f1');
    expect(row).toMatchObject({
      attempts: 1,
      runAfter: 20_000,
      version: '1764100000000|123',
      uploadId: 'up_1',
      conversionId: 'up_1',
      original: 'orig-1',
    });
    // Times past 2^31 (milliseconds since 1970) come back as numbers.
    expect(typeof row!.runAfter).toBe('number');
  });

  it('forgets a file', async () => {
    await queue.remove('f1');
    await queue.remove('missing');
    expect((await queue.due(1e15, 10)).map((row) => row.file)).toEqual(['f2']);
    expect(await queue.claim('f1', 'a', 1, 0)).toBeNull();
  });

  it('stores times in milliseconds since 1970', async () => {
    const now = Date.UTC(2026, 10, 25, 22, 0, 0);
    await queue.add(upload('f3', now));
    expect(await queue.claim('f3', 'a', now + 90_000, now)).toMatchObject({ queuedAt: now });
    expect(await queue.claim('f3', 'b', now + 90_000, now + 1)).toBeNull();
    expect(await queue.claim('f3', 'b', now + 200_000, now + 90_001)).toMatchObject({
      file: 'f3',
    });
  });
});
