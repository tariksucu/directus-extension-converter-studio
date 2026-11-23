import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/convert-file';
import { client, fakeApi, fakeDirectus } from './helpers';

const base = { to: 'jpg', maxCredits: 20, timeoutMs: 60_000, emitEvents: true } as const;

describe('convertFile', () => {
  it('saves the result as a new file in the source folder', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('IMG_0001.HEIC', 'image/heic');
    directus.files.get(id)!.row['folder'] = 'f0f0f0f0-0000-4000-8000-000000000000';
    const api = fakeApi({ credits: 1 });
    const outcome = await convertFile(directus.services, client(api.fetch), {
      ...base,
      fileId: id,
      result: { mode: 'new' },
    });
    expect(outcome.replaced).toBe(false);
    expect(outcome.file).not.toBe(id);
    expect(outcome.conversion.credits).toBe(1);
    const saved = directus.files.get(outcome.file)!;
    expect(saved.row).toMatchObject({
      filename_download: 'IMG_0001.jpg',
      type: 'image/jpeg',
      title: 'IMG_0001',
      folder: 'f0f0f0f0-0000-4000-8000-000000000000',
    });
    expect(new TextDecoder().decode(saved.bytes)).toBe('converted-bytes');
    // The original is untouched.
    expect(directus.files.get(id)!.row['type']).toBe('image/heic');
    // The bytes sent are the file's own.
    const put = api.requests.find((r) => r.method === 'PUT')!;
    expect(new TextDecoder().decode(put.body!)).toBe('bytes of IMG_0001.HEIC');
  });

  it('puts a new file in the chosen folder, or at the root', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('a.heic', 'image/heic');
    const outcome = await convertFile(directus.services, client(fakeApi().fetch), {
      ...base,
      fileId: id,
      result: { mode: 'new', folder: '11111111-2222-4333-8444-555555555555' },
    });
    expect(directus.files.get(outcome.file)!.row['folder']).toBe(
      '11111111-2222-4333-8444-555555555555',
    );
  });

  it('replaces the file in place and keeps the original first, without events', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('IMG_0002.heic', 'image/heic');
    const outcome = await convertFile(directus.services, client(fakeApi().fetch), {
      ...base,
      fileId: id,
      result: { mode: 'replace', originalsFolder: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    });
    expect(outcome).toMatchObject({
      file: id,
      replaced: true,
      name: 'IMG_0002.jpg',
      type: 'image/jpeg',
    });
    const replaced = directus.files.get(id)!;
    expect(replaced.row).toMatchObject({
      filename_download: 'IMG_0002.jpg',
      type: 'image/jpeg',
      title: 'IMG_0002',
    });
    expect(new TextDecoder().decode(replaced.bytes)).toBe('converted-bytes');
    const original = directus.files.get(outcome.original!)!;
    expect(original.row).toMatchObject({
      filename_download: 'IMG_0002.heic',
      type: 'image/heic',
      folder: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    expect(String(original.row['description'])).toContain(id);
    expect(new TextDecoder().decode(original.bytes)).toBe('bytes of IMG_0002.heic');
    // The kept original makes no event (the hook would convert it again); the replacement does.
    expect(directus.events).toEqual([
      { key: outcome.original, emitted: false },
      { key: id, emitted: true },
    ]);
  });

  it('replaces without keeping the original when asked', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('clip.mov', 'video/quicktime');
    const outcome = await convertFile(directus.services, client(fakeApi().fetch), {
      ...base,
      to: 'mp4',
      fileId: id,
      result: { mode: 'replace', originalsFolder: false },
    });
    expect(outcome.original).toBeNull();
    expect(directus.files.size).toBe(1);
    expect(directus.files.get(id)!.row['type']).toBe('video/mp4');
  });

  it('leaves a file that changed meanwhile alone and drops the kept original', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('IMG_0003.heic', 'image/heic');
    const api = fakeApi({ processingPolls: 1 });
    const c = client(api.fetch);
    // Someone uploads a new version while the conversion runs.
    const realFinish = c.finish.bind(c);
    c.finish = async (view, timeout) => {
      const done = await realFinish(view, timeout);
      directus.files.get(id)!.row['uploaded_on'] = '2026-11-22T00:00:00.000Z';
      return done;
    };
    const error = await convertFile(directus.services, c, {
      ...base,
      fileId: id,
      result: { mode: 'replace', originalsFolder: null },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'fileChanged' });
    expect(directus.files.get(id)!.row['type']).toBe('image/heic');
    expect(directus.files.size).toBe(1);
    expect(directus.deleted).toHaveLength(1);
  });

  it('converts a link into a new file', async () => {
    const directus = fakeDirectus();
    const api = fakeApi();
    const outcome = await convertFile(directus.services, client(api.fetch), {
      ...base,
      url: 'https://example.com/remote.heic',
      result: { mode: 'new', folder: null },
    });
    expect(directus.files.get(outcome.file)!.row).toMatchObject({
      filename_download: 'remote.jpg',
      folder: null,
    });
    expect(api.requests.find((r) => r.url.endsWith('/v1/conversions'))!.json).toMatchObject({
      url: 'https://example.com/remote.heic',
      to: 'jpg',
      maxCredits: 20,
    });
  });

  it('refuses what cannot be done before spending anything', async () => {
    const directus = fakeDirectus();
    const jpg = directus.addFile('photo.jpg', 'image/jpeg');
    const empty = directus.addFile('empty.heic', 'image/heic', new Uint8Array());
    const api = fakeApi();
    const c = client(api.fetch);
    await expect(
      convertFile(directus.services, c, { ...base, fileId: jpg, result: { mode: 'new' } }),
    ).rejects.toMatchObject({ code: 'alreadyTarget' });
    await expect(
      convertFile(directus.services, c, { ...base, fileId: empty, result: { mode: 'new' } }),
    ).rejects.toMatchObject({ code: 'sourceEmpty' });
    await expect(
      convertFile(directus.services, c, {
        ...base,
        fileId: '00000000-0000-4000-8000-000000000000',
        result: { mode: 'new' },
      }),
    ).rejects.toMatchObject({ code: 'sourceNotFound' });
    await expect(
      convertFile(directus.services, c, {
        ...base,
        url: 'https://example.com/a.heic',
        result: { mode: 'replace', originalsFolder: null },
      }),
    ).rejects.toMatchObject({ code: 'invalidOptions' });
    expect(api.requests).toHaveLength(0);
  });

  it('sends the options and the credit limit, and saves nothing when the price is above it', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('clip.mov', 'video/quicktime');
    const api = fakeApi({ credits: 30 });
    await expect(
      convertFile(directus.services, client(api.fetch), {
        ...base,
        to: 'mp4',
        options: { height: '720' },
        maxCredits: 20,
        fileId: id,
        result: { mode: 'replace', originalsFolder: null },
      }),
    ).rejects.toMatchObject({ code: 'overMaxCredits' });
    expect(api.requests.find((r) => r.url.endsWith('/v1/conversions'))!.json).toMatchObject({
      to: 'mp4',
      options: { height: '720' },
      maxCredits: 20,
    });
    expect(directus.files.size).toBe(1);
    expect(directus.files.get(id)!.row['type']).toBe('video/quicktime');
  });
});
