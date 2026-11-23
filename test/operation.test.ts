import { describe, expect, it } from 'vitest';
import { failure, parseOptions, runOperation } from '../src/lib/operation';
import { ConverterStudioError } from '../src/lib/errors';
import { client, fakeApi, fakeDirectus, settings } from './helpers';

const FILE = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';

describe('parseOptions', () => {
  it('reads a file id, a target and the defaults', () => {
    expect(parseOptions({ file: FILE.toUpperCase(), to: 'JPEG' }, settings())).toEqual({
      fileId: FILE,
      url: null,
      to: 'jpg',
      result: 'new',
      folder: null,
      keepOriginal: true,
      options: undefined,
      maxCredits: 20,
      timeoutMs: 600_000,
      permissions: '$full',
    });
  });

  it('takes a file object from the data chain and JSON options as text or object', () => {
    const parsed = parseOptions(
      {
        file: { id: FILE, type: 'image/heic' },
        to: 'webp',
        options: '{"quality":"small"}',
        maxCredits: '3',
      },
      settings(),
    );
    expect(parsed).toMatchObject({
      fileId: FILE,
      to: 'webp',
      options: { quality: 'small' },
      maxCredits: 3,
    });
    expect(
      parseOptions({ file: FILE, to: 'pdf', options: {} }, settings()).options,
    ).toBeUndefined();
  });

  it('uses CONVERTER_STUDIO_MAX_CREDITS when the operation sets no limit', () => {
    expect(
      parseOptions({ file: FILE, to: 'mp4' }, settings({ CONVERTER_STUDIO_MAX_CREDITS: 50 }))
        .maxCredits,
    ).toBe(50);
  });

  it.each([
    [{ to: 'jpg' }, 'Give the file'],
    [{ file: FILE, url: 'https://example.com/a', to: 'jpg' }, 'not both'],
    [{ file: 'not-a-uuid', to: 'jpg' }, 'UUID'],
    [{ file: FILE, to: 'exe' }, 'format id'],
    [{ url: 'ftp://example.com/a', to: 'jpg' }, 'http'],
    [{ url: 'https://example.com/a', to: 'jpg', result: 'replace' }, 'Only a Directus file'],
    [{ file: FILE, to: 'jpg', options: '[1]' }, 'JSON object'],
    [{ file: FILE, to: 'jpg', maxCredits: -1 }, 'whole number'],
    [{ file: FILE, to: 'jpg', folder: 'root' }, 'folder id'],
  ])('refuses %j', (options, message) => {
    expect(() => parseOptions(options, settings())).toThrow(message);
  });
});

describe('runOperation', () => {
  it('converts a file into a new file and returns its id', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('IMG_0001.HEIC', 'image/heic');
    let asked = '';
    const result = await runOperation(
      { file: id, to: 'jpg', permissions: '$trigger' },
      settings(),
      async (permissions) => {
        asked = permissions;
        return directus.services;
      },
      client(fakeApi().fetch),
    );
    expect(asked).toBe('$trigger');
    expect(result).toMatchObject({
      source: id,
      replaced: false,
      name: 'IMG_0001.jpg',
      type: 'image/jpeg',
    });
    expect(directus.files.get(result.file)).toBeDefined();
    // Like Directus's AI image operation: no files.upload event, so a Flow on uploads cannot loop.
    expect(directus.events.at(-1)).toEqual({ key: result.file, emitted: false });
  });

  it('replaces a file and keeps the original in the originals folder', async () => {
    const directus = fakeDirectus();
    const id = directus.addFile('clip.mov', 'video/quicktime');
    const result = await runOperation(
      { file: id, to: 'mp4', result: 'replace' },
      settings(),
      async () => directus.services,
      client(fakeApi().fetch),
    );
    expect(result).toMatchObject({ file: id, replaced: true });
    expect(directus.files.get(result.original!)!.row['folder']).toBe(
      [...directus.folders.keys()][0],
    );
  });

  it('fails with a plain object the reject path can read', async () => {
    const notConfigured = await runOperation(
      { file: FILE, to: 'jpg' },
      settings({ CONVERTER_STUDIO_API_KEY: '' }),
      async () => {
        throw new Error('not reached');
      },
    ).catch((e: unknown) => e);
    expect(notConfigured).toEqual({
      code: 'notConfigured',
      message: 'No Converter Studio API key is set (CONVERTER_STUDIO_API_KEY).',
    });
    expect(JSON.parse(JSON.stringify(notConfigured))).toEqual(notConfigured);

    const directus = fakeDirectus();
    const id = directus.addFile('clip.mov', 'video/quicktime');
    const quoted = await runOperation(
      { file: id, to: 'mp4', maxCredits: 2 },
      settings(),
      async () => directus.services,
      client(fakeApi({ credits: 7 }).fetch),
    ).catch((e: unknown) => e);
    expect(quoted).toMatchObject({ code: 'overMaxCredits', credits: 7, conversion: 'upload0001' });
  });

  it('turns unknown errors into code "unknown"', () => {
    expect(failure(new Error('boom'))).toEqual({ code: 'unknown', message: 'boom' });
    expect(
      failure(new ConverterStudioError('timeout', 'Too slow.', { params: { id: 'abc12345' } })),
    ).toEqual({
      code: 'timeout',
      message: 'Too slow.',
      conversion: 'abc12345',
    });
  });
});
