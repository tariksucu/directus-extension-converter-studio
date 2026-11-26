import { describe, expect, it } from 'vitest';
import { MemoryUploadQueue } from '../src/lib/queue';
import { HOLD_MS, UploadConverter } from '../src/lib/uploads';
import { client, fakeApi, fakeDirectus, quietLogger, settings } from './helpers';

/**
 * Uploads waiting to be converted survive a restart of Directus: the queue is kept (in Directus, a
 * table of its database; here the same store in memory, shared by "before" and "after"), and a
 * conversion already started at Converter Studio is picked up, never started or paid for again.
 */

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const never = () => new Promise<Response>(() => {});
const sleep = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** Requests matching `stop` never get an answer: the process "stopped" while waiting for it. */
function stoppingAt(fetch: Fetch, stop: (method: string, path: string) => boolean): Fetch {
  return async (input, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = new URL(input).pathname.replace(/^\/api/, '');
    if (stop(method, path)) {
      // The request reaches the API (the work happens there); its answer is lost.
      await fetch(input, init);
      return never();
    }
    return fetch(input, init);
  };
}

function world(env: Record<string, unknown> = {}, api = fakeApi()) {
  const directus = fakeDirectus();
  const queue = new MemoryUploadQueue();
  let now = Date.UTC(2026, 10, 25, 22, 0, 0);
  const delayed: Array<() => void> = [];
  const process = (fetch: Fetch = api.fetch, instance = 'process') => {
    const logger = quietLogger();
    const converter = new UploadConverter({
      settings: settings(env),
      client: client(fetch),
      services: async () => directus.services,
      logger,
      queue,
      instance,
      now: () => now,
      delay: (_ms, job) => void delayed.push(job),
    });
    return { converter, logger };
  };
  const count = (method: string, path: string) =>
    api.requests.filter((r) => r.method === method && new URL(r.url).pathname.endsWith(path))
      .length;
  return {
    api,
    directus,
    queue,
    delayed,
    process,
    count,
    advance: (ms: number) => (now += ms),
  };
}

describe('uploads waiting to be converted, across a restart', () => {
  it('keeps an upload in the queue until it is converted', async () => {
    const { api, directus, queue, process } = world();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { converter } = process(async (input, init) => {
      if (input.includes('/download')) await gate;
      return api.fetch(input, init);
    });
    const key = directus.addFile('IMG_1.HEIC', 'image/heic');
    converter.onUpload({ key, fileName: 'IMG_1.HEIC', type: 'image/heic', user: 'u1' });
    await sleep(20);
    expect(queue.rows.get(key)).toMatchObject({ file: key, rule: 'heic', user: 'u1' });
    expect(queue.rows.get(key)!.claimedBy).toBe('process');
    release();
    await converter.idle();
    expect(queue.rows.size).toBe(0);
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
  });

  it('converts after a restart what was waiting before it, once', async () => {
    const { directus, queue, process, count } = world();
    const key = directus.addFile('IMG_2.HEIC', 'image/heic');
    // Stopped right after the upload event, before its conversion started.
    await queue.add({ file: key, rule: 'heic', fileName: 'IMG_2.HEIC', user: 'u1', queuedAt: 1 });

    const { converter, logger } = process();
    await converter.start();
    await converter.idle();
    expect(directus.files.get(key)!.row).toMatchObject({
      filename_download: 'IMG_2.jpg',
      type: 'image/jpeg',
    });
    expect(count('POST', '/v1/uploads')).toBe(1);
    expect(count('POST', '/v1/conversions')).toBe(1);
    expect(queue.rows.size).toBe(0);
    expect(logger.lines.some((l) => l.message.includes('1 upload was waiting'))).toBe(true);
  });

  it('picks up a conversion that was under way, without starting or paying for it again', async () => {
    const { api, directus, queue, process, count, advance } = world(
      {},
      fakeApi({ processingPolls: 3 }),
    );
    const key = directus.addFile('clip.mov', 'video/quicktime');
    // Before: the conversion started at Converter Studio, then Directus stopped while waiting.
    const before = process(
      stoppingAt(
        api.fetch,
        (method, path) => method === 'GET' && path.startsWith('/v1/conversions/'),
      ),
      'before',
    );
    before.converter.onUpload({ key, fileName: 'clip.mov', type: 'video/quicktime', user: 'u1' });
    await sleep(20);
    const row = queue.rows.get(key)!;
    expect(row.uploadId).toBeTruthy();
    expect(row.conversionId).toBe(row.uploadId);
    expect(directus.files.get(key)!.row['type']).toBe('video/quicktime');

    // After the restart: held by the stopped process until its hold runs out.
    const after = process(api.fetch, 'after');
    await after.converter.start();
    await after.converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('video/quicktime');
    advance(HOLD_MS + 1);
    await after.converter.sweep();
    await after.converter.idle();

    expect(directus.files.get(key)!.row).toMatchObject({
      filename_download: 'clip.mp4',
      type: 'video/mp4',
    });
    expect(count('POST', '/v1/uploads')).toBe(1);
    expect(count('POST', '/v1/conversions')).toBe(1);
    expect(api.conversions.size).toBe(1);
    // The original is kept once.
    expect(directus.files.size).toBe(2);
    expect(queue.rows.size).toBe(0);
    expect(
      after.logger.lines.some((l) => l.message.includes(`started before (${row.conversionId})`)),
    ).toBe(true);
  });

  it('gets the conversion whose answer was lost with the same Idempotency-Key, not a second one', async () => {
    const { api, directus, queue, process, count, advance } = world();
    const key = directus.addFile('IMG_3.HEIC', 'image/heic');
    // Before: the conversion was started, but Directus stopped before its answer came.
    const before = process(
      stoppingAt(api.fetch, (method, path) => method === 'POST' && path === '/v1/conversions'),
      'before',
    );
    before.converter.onUpload({ key, fileName: 'IMG_3.HEIC', type: 'image/heic', user: null });
    await sleep(20);
    const uploadId = queue.rows.get(key)!.uploadId;
    expect(uploadId).toBeTruthy();
    expect(queue.rows.get(key)!.conversionId).toBeNull();
    expect(api.conversions.size).toBe(1);

    advance(HOLD_MS + 1);
    const after = process(api.fetch, 'after');
    await after.converter.start();
    await after.converter.idle();

    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(api.conversions.size).toBe(1);
    expect(count('POST', '/v1/uploads')).toBe(1);
    const posts = api.requests.filter(
      (r) => r.method === 'POST' && r.url.endsWith('/v1/conversions'),
    );
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers['idempotency-key']).toBe(posts[0]!.headers['idempotency-key']);
    expect(posts[0]!.headers['idempotency-key']).toBe(`directus-upload-${uploadId}`);
  });

  it('keeps the original once when it stopped between keeping it and replacing the file', async () => {
    const { api, directus, queue, process, advance } = world();
    const key = directus.addFile('IMG_4.HEIC', 'image/heic');
    const before = process(
      stoppingAt(api.fetch, (method, path) => method === 'GET' && path.includes('/download')),
      'before',
    );
    before.converter.onUpload({ key, fileName: 'IMG_4.HEIC', type: 'image/heic', user: null });
    await sleep(20);
    const original = queue.rows.get(key)!.original;
    expect(original).toBeTruthy();
    expect(directus.files.size).toBe(2);

    advance(HOLD_MS + 1);
    const after = process(api.fetch, 'after');
    await after.converter.start();
    await after.converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(directus.files.size).toBe(2);
    expect(directus.files.get(original!)!.row['type']).toBe('image/heic');
  });

  it('drops the original kept before a restart when the result expired meanwhile', async () => {
    const { api, directus, queue, process, count, advance } = world();
    const key = directus.addFile('IMG_8.HEIC', 'image/heic');
    const before = process(
      stoppingAt(api.fetch, (method, path) => method === 'GET' && path.includes('/download')),
      'before',
    );
    before.converter.onUpload({ key, fileName: 'IMG_8.HEIC', type: 'image/heic', user: 'u1' });
    await sleep(20);
    const original = queue.rows.get(key)!.original!;
    // Directus stayed down longer than Converter Studio keeps results.
    const conversion = [...api.conversions.values()][0]!;
    Object.assign(conversion, { status: 'expired', downloadUrl: null });

    advance(HOLD_MS + 1);
    const after = process(api.fetch, 'after');
    await after.converter.start();
    await after.converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/heic');
    expect(directus.files.has(original)).toBe(false);
    expect(directus.files.size).toBe(1);
    expect(queue.rows.size).toBe(0);
    expect(count('POST', '/v1/conversions')).toBe(1);
    expect(directus.notifications).toHaveLength(1);
  });

  it('starts over when the file was replaced since, dropping the original kept for the old one', async () => {
    const { api, directus, queue, process, count, advance } = world();
    const key = directus.addFile('IMG_5.HEIC', 'image/heic');
    const before = process(
      stoppingAt(api.fetch, (method, path) => method === 'GET' && path.includes('/download')),
      'before',
    );
    before.converter.onUpload({ key, fileName: 'IMG_5.HEIC', type: 'image/heic', user: null });
    await sleep(20);
    const stale = queue.rows.get(key)!.original!;
    // Another HEIC uploaded over it meanwhile (a new version of the file).
    const file = directus.files.get(key)!;
    file.bytes = new TextEncoder().encode('a newer photo, longer than the first');
    file.row['filesize'] = file.bytes.byteLength;
    file.row['uploaded_on'] = new Date(Date.UTC(2026, 10, 25)).toISOString();

    advance(HOLD_MS + 1);
    const after = process(api.fetch, 'after');
    await after.converter.start();
    await after.converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(directus.files.has(stale)).toBe(false);
    expect(count('POST', '/v1/uploads')).toBe(2);
    expect(directus.files.size).toBe(2);
  });

  it('tries a busy API again by picking up the started conversion, not by paying twice', async () => {
    const busy = { status: 503, body: { error: { code: 'serverBusy', message: 'Busy.' } } };
    const api = fakeApi({ once: { 'GET /v1/conversions/:id': Array(4).fill(busy) } });
    const { directus, queue, process, count, delayed } = world({}, api);
    const { converter } = process();
    const key = directus.addFile('IMG_6.HEIC', 'image/heic');
    converter.onUpload({ key, fileName: 'IMG_6.HEIC', type: 'image/heic', user: null });
    await sleep(20);
    expect(delayed).toHaveLength(1);
    expect(queue.rows.get(key)).toMatchObject({ attempts: 1 });
    delayed[0]!();
    await converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(count('POST', '/v1/uploads')).toBe(1);
    expect(count('POST', '/v1/conversions')).toBe(1);
  });

  it('never lets two instances convert the same upload', async () => {
    const { directus, queue, process, count } = world({}, fakeApi({ processingPolls: 2 }));
    const keys = ['a', 'b', 'c'].map((n) => directus.addFile(`${n}.heic`, 'image/heic'));
    for (const [i, key] of keys.entries())
      await queue.add({ file: key, rule: 'heic', fileName: null, user: null, queuedAt: i });
    const one = process(undefined, 'one');
    const two = process(undefined, 'two');
    await Promise.all([one.converter.start(), two.converter.start()]);
    await Promise.all([one.converter.idle(), two.converter.idle()]);
    for (const key of keys) expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(count('POST', '/v1/uploads')).toBe(3);
    expect(count('POST', '/v1/conversions')).toBe(3);
  });

  it('forgets a deleted file that was waiting', async () => {
    const { directus, queue, process, count } = world();
    const key = directus.addFile('IMG_7.HEIC', 'image/heic');
    await queue.add({ file: key, rule: 'heic', fileName: null, user: null, queuedAt: 1 });
    directus.files.delete(key);
    const { converter } = process();
    await converter.onDelete([key]);
    await converter.start();
    await converter.idle();
    expect(queue.rows.size).toBe(0);
    expect(count('POST', '/v1/uploads')).toBe(0);
  });

  it('does not send what waits while conversions are paused, and tells the uploader once', async () => {
    const api = fakeApi({
      once: {
        'POST /v1/conversions': [
          { status: 402, body: { error: { code: 'notEnoughCredits', message: '0 are left.' } } },
        ],
      },
    });
    const { directus, queue, process, count } = world({ CONVERTER_STUDIO_CONCURRENCY: 1 }, api);
    const { converter } = process();
    for (const name of ['a.heic', 'b.heic', 'c.heic'])
      converter.onUpload({
        key: directus.addFile(name, 'image/heic'),
        fileName: name,
        type: 'image/heic',
        user: 'u1',
      });
    await converter.idle();
    expect(count('POST', '/v1/uploads')).toBe(1);
    expect(queue.rows.size).toBe(0);
    expect(directus.notifications).toHaveLength(2);
    expect(String(directus.notifications[1]!['message'])).toContain('Conversions are paused until');
  });
});
