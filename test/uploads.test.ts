import { describe, expect, it } from 'vitest';
import { ORIGINALS_FOLDER_NAME } from '../src/lib/settings';
import { UploadConverter } from '../src/lib/uploads';
import { KEY, client, fakeApi, fakeDirectus, quietLogger, settings } from './helpers';

function setup(env: Record<string, unknown> = {}, api = fakeApi()) {
  const directus = fakeDirectus();
  const logger = quietLogger();
  const delayed: Array<() => void> = [];
  let now = Date.UTC(2026, 10, 22, 3, 0, 0);
  const converter = new UploadConverter({
    settings: settings(env),
    client: client(api.fetch),
    services: async () => directus.services,
    logger,
    now: () => now,
    delay: (_ms, job) => void delayed.push(job),
  });
  const upload = (name: string, type: string, user: string | null = 'user-1') => {
    const key = directus.addFile(name, type);
    const queued = converter.onUpload({ key, fileName: name, type, user });
    return { key, queued };
  };
  return {
    directus,
    logger,
    converter,
    api,
    delayed,
    upload,
    advance: (ms: number) => (now += ms),
  };
}

describe('UploadConverter', () => {
  it('replaces a HEIC upload with a JPG and keeps the original in its own folder', async () => {
    const { directus, logger, converter, upload } = setup();
    const { key, queued } = upload('IMG_0001.HEIC', 'image/heic');
    expect(queued).toBe(true);
    await converter.idle();
    expect(directus.files.get(key)!.row).toMatchObject({
      filename_download: 'IMG_0001.jpg',
      type: 'image/jpeg',
    });
    const folder = [...directus.folders.values()][0]!;
    expect(folder['name']).toBe(ORIGINALS_FOLDER_NAME);
    const original = [...directus.files.values()].find((f) => f.row['id'] !== key)!;
    expect(original.row).toMatchObject({ type: 'image/heic', folder: folder['id'] });
    expect(logger.lines.at(-1)!.message).toContain('was converted to IMG_0001.jpg (1 credit)');
    expect(logger.lines.map((l) => l.message).join('\n')).not.toContain(KEY);
  });

  it('makes the originals folder only once', async () => {
    const { directus, converter, upload } = setup();
    upload('a.heic', 'image/heic');
    upload('b.heic', 'image/heic');
    upload('c.cr2', 'image/x-canon-cr2');
    await converter.idle();
    expect(directus.folders.size).toBe(1);
    expect(directus.files.size).toBe(6);
  });

  it('makes the originals folder again when it was deleted', async () => {
    const { directus, converter, upload } = setup();
    upload('a.heic', 'image/heic');
    await converter.idle();
    directus.folders.clear();
    const { key } = upload('b.heic', 'image/heic');
    await converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
    expect(directus.folders.size).toBe(1);
  });

  it('leaves alone what browsers already use, and rules that are off', async () => {
    const { converter, upload, api } = setup();
    expect(upload('photo.jpg', 'image/jpeg').queued).toBe(false);
    expect(upload('clip.webm', 'video/webm').queued).toBe(false);
    expect(
      upload(
        'report.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ).queued,
    ).toBe(false);
    expect(upload('song.wav', 'audio/wav').queued).toBe(false);
    await converter.idle();
    expect(api.requests).toHaveLength(0);
  });

  it('converts office documents to PDF when that rule is on', async () => {
    const { directus, converter, upload } = setup({ CONVERTER_STUDIO_UPLOAD_RULES: 'office' });
    const { key } = upload(
      'report.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(upload('IMG.heic', 'image/heic').queued).toBe(false);
    await converter.idle();
    expect(directus.files.get(key)!.row).toMatchObject({
      filename_download: 'report.pdf',
      type: 'application/pdf',
    });
  });

  it('in copy mode, saves the JPG as a new file in the chosen folder', async () => {
    const folder = '12345678-1234-4234-8234-123456789012';
    const { directus, converter, upload } = setup({
      CONVERTER_STUDIO_UPLOADS: 'copy',
      CONVERTER_STUDIO_FOLDER: folder,
    });
    const { key } = upload('IMG.heic', 'image/heic');
    await converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/heic');
    const copy = [...directus.files.values()].find((f) => f.row['id'] !== key)!;
    expect(copy.row).toMatchObject({ filename_download: 'IMG.jpg', folder });
    expect(directus.folders.size).toBe(0);
  });

  it('ignores the event of a file it is already converting', async () => {
    const { directus, converter, upload, api } = setup();
    const { key } = upload('a.heic', 'image/heic');
    expect(converter.onUpload({ key, fileName: 'a.heic', type: 'image/heic', user: null })).toBe(
      false,
    );
    await converter.idle();
    expect(api.requests.filter((r) => r.url.endsWith('/v1/conversions'))).toHaveLength(1);
    // The replacement's own event (a JPG now) is not converted again.
    expect(converter.onUpload({ key, fileName: 'a.jpg', type: 'image/jpeg', user: null })).toBe(
      false,
    );
    expect(directus.files.get(key)!.row['type']).toBe('image/jpeg');
  });

  it('runs at most CONVERTER_STUDIO_CONCURRENCY conversions at once', async () => {
    let active = 0;
    let most = 0;
    const api = fakeApi();
    const slow = async (input: string, init?: RequestInit) => {
      active++;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return api.fetch(input, init);
    };
    const { converter, upload } = setup(
      { CONVERTER_STUDIO_CONCURRENCY: 1 },
      { ...api, fetch: slow },
    );
    for (let i = 0; i < 4; i++) upload(`${i}.heic`, 'image/heic');
    await converter.idle();
    expect(most).toBe(1);
  });

  it('pauses when the account is out of credits, until they renew, and tells the uploader once', async () => {
    const renewsAt = '2026-11-23T00:00:00.000Z';
    const api = fakeApi({
      renewsAt,
      once: {
        'POST /v1/conversions': [
          {
            status: 402,
            body: {
              error: { code: 'notEnoughCredits', message: 'This needs 1 credit; 0 are left.' },
            },
          },
        ],
      },
    });
    const { directus, logger, converter, upload, advance } = setup({}, api);
    const first = upload('a.heic', 'image/heic');
    await converter.idle();
    expect(directus.files.get(first.key)!.row['type']).toBe('image/heic');
    expect(directus.notifications).toHaveLength(1);
    expect(directus.notifications[0]).toMatchObject({
      recipient: 'user-1',
      subject: 'Converter Studio could not convert a.heic',
      collection: 'directus_files',
      item: first.key,
    });
    expect(String(directus.notifications[0]!['message'])).toContain('0 are left');
    expect(logger.lines.some((l) => l.message.includes(`paused until ${renewsAt}`))).toBe(true);

    // While paused: nothing is sent, the uploader is told once.
    const uploadsBefore = api.requests.filter((r) => r.url.endsWith('/v1/uploads')).length;
    expect(upload('b.heic', 'image/heic').queued).toBe(false);
    expect(upload('c.heic', 'image/heic').queued).toBe(false);
    await converter.idle();
    expect(api.requests.filter((r) => r.url.endsWith('/v1/uploads')).length).toBe(uploadsBefore);
    expect(directus.notifications).toHaveLength(2);

    // Once the credits renew, uploads convert again.
    advance(24 * 3600_000);
    expect(upload('d.heic', 'image/heic').queued).toBe(true);
    await converter.idle();
  });

  it('pauses an hour when the key does not work', async () => {
    const api = fakeApi({
      once: {
        'POST /v1/uploads': [
          { status: 401, body: { error: { code: 'invalidApiKey', message: 'Bad key.' } } },
        ],
      },
    });
    const { converter, upload, advance } = setup({}, api);
    upload('a.heic', 'image/heic');
    await converter.idle();
    expect(upload('b.heic', 'image/heic').queued).toBe(false);
    advance(61 * 60_000);
    expect(upload('c.heic', 'image/heic').queued).toBe(true);
    await converter.idle();
  });

  it('tries a busy API again later, then gives up and tells the uploader', async () => {
    const busy = { status: 503, body: { error: { code: 'serverBusy', message: 'Busy.' } } };
    const api = fakeApi({ once: { 'POST /v1/uploads': Array(12).fill(busy) } });
    const { directus, converter, upload, delayed } = setup({}, api);
    const { key } = upload('a.heic', 'image/heic');
    for (let round = 0; round < 2; round++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(delayed).toHaveLength(round + 1);
      delayed[round]!();
    }
    await converter.idle();
    expect(directus.files.get(key)!.row['type']).toBe('image/heic');
    expect(directus.notifications).toHaveLength(1);
    expect(directus.notifications[0]!['subject']).toContain('a.heic');
  });

  it('notifies nobody when notifications are off or nobody uploaded it', async () => {
    const api = fakeApi({ settle: 'failed', failCode: 'conversionFailed' });
    const off = setup({ CONVERTER_STUDIO_NOTIFY: false }, api);
    off.upload('a.heic', 'image/heic');
    await off.converter.idle();
    expect(off.directus.notifications).toHaveLength(0);
    const anonymous = setup({}, fakeApi({ settle: 'failed' }));
    anonymous.upload('a.heic', 'image/heic', null);
    await anonymous.converter.idle();
    expect(anonymous.directus.notifications).toHaveLength(0);
  });
});
