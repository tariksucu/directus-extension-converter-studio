import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ConverterStudioClient, USER_AGENT, VERSION, partsOf, uploadName } from '../src/lib/client';
import { ConverterStudioError } from '../src/lib/errors';
import { API, KEY, client, fakeApi } from './helpers';

const bytes = (n: number) => new Uint8Array(n).map((_, i) => i % 251);
const streamOf = (data: Uint8Array, chunk = 7) =>
  Readable.from(
    (function* () {
      for (let i = 0; i < data.byteLength; i += chunk)
        yield Buffer.from(data.subarray(i, i + chunk));
    })(),
  );

describe('partsOf', () => {
  it('cuts a stream into parts of the given size', async () => {
    const parts: number[] = [];
    for await (const part of partsOf(streamOf(bytes(25), 4), 10)) parts.push(part.byteLength);
    expect(parts).toEqual([10, 10, 5]);
  });
});

describe('uploadName', () => {
  it('keeps the extension of a long name and drops line breaks', () => {
    const name = uploadName(`${'a'.repeat(300)}.heic`);
    expect(name).toHaveLength(255);
    expect(name.endsWith('.heic')).toBe(true);
    expect(uploadName('a\nb.jpg')).toBe('ab.jpg');
  });
});

describe('ConverterStudioClient', () => {
  it('uploads in one request and sends the key only to the API', async () => {
    const api = fakeApi();
    const result = await client(api.fetch).upload({
      fileName: 'IMG_0001.HEIC',
      size: 30,
      stream: streamOf(bytes(30)),
    });
    expect(result.id).toMatch(/^upload/);
    const [slot, put] = api.requests;
    expect(slot!.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(slot!.json).toEqual({ fileName: 'IMG_0001.HEIC', size: 30 });
    expect(put!.method).toBe('PUT');
    expect(put!.url).toContain('token=upload-token');
    expect(put!.headers['authorization']).toBeUndefined();
    expect(put!.headers['upload-offset']).toBeUndefined();
    expect(put!.body?.byteLength).toBe(30);
  });

  it('uploads a large file in parts with Upload-Offset', async () => {
    const api = fakeApi({ partBytes: 10 });
    await client(api.fetch).upload({
      fileName: 'big.mov',
      size: 25,
      stream: streamOf(bytes(25), 3),
    });
    const puts = api.requests.filter((r) => r.method === 'PUT');
    expect(puts.map((r) => r.headers['upload-offset'])).toEqual(['0', '10', '20']);
    expect(puts.map((r) => r.body?.byteLength)).toEqual([10, 10, 5]);
  });

  it('refuses an upload that did not arrive whole', async () => {
    const api = fakeApi();
    await expect(
      client(api.fetch).upload({ fileName: 'a.heic', size: 50, stream: streamOf(bytes(20)) }),
    ).rejects.toMatchObject({ code: 'uploadIncomplete' });
  });

  it('refuses an empty file before calling the API', async () => {
    const api = fakeApi();
    await expect(
      client(api.fetch).upload({ fileName: 'a.heic', size: 0, stream: streamOf(bytes(0)) }),
    ).rejects.toMatchObject({ code: 'sourceEmpty' });
    expect(api.requests).toHaveLength(0);
  });

  it('waits on the server until the conversion is done', async () => {
    const api = fakeApi({ processingPolls: 2 });
    const c = client(api.fetch);
    const started = await c.start({ url: 'https://example.com/a.heic', to: 'jpg', maxCredits: 5 });
    const done = await c.finish(started, 60_000);
    expect(done.status).toBe('done');
    expect(done.downloadUrl).toContain('/download');
    const polls = api.requests.filter(
      (r) => r.method === 'GET' && r.url.includes('/v1/conversions/'),
    );
    expect(polls.length).toBe(3);
    expect(polls[0]!.url).toMatch(/\?wait=\d+$/);
  });

  it('starts a conversion with an Idempotency-Key, so a retry after a lost answer gets the same one', async () => {
    const api = fakeApi();
    let lost = 1;
    // The first answer is lost on the way back (the conversion did start): the client retries.
    const fetch = async (input: string, init?: RequestInit) => {
      const response = await api.fetch(input, init);
      if (init?.method === 'POST' && input.endsWith('/v1/conversions') && lost-- > 0)
        throw new TypeError('fetch failed');
      return response;
    };
    const c = client(fetch);
    const first = await c.start({ url: 'https://example.com/a.heic', to: 'jpg', maxCredits: 5 });
    const posts = api.requests.filter((r) => r.url.endsWith('/v1/conversions'));
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers['idempotency-key']).toMatch(/^directus-[0-9a-f-]{36}$/);
    expect(posts[1]!.headers['idempotency-key']).toBe(posts[0]!.headers['idempotency-key']);
    expect(api.conversions.size).toBe(1);
    expect(first.id).toBe([...api.conversions.keys()][0]);
    // Another call is another conversion; a given key is sent as it is.
    await c.start({ url: 'https://example.com/b.heic', to: 'jpg', maxCredits: 5 });
    await c.start({ uploadId: 'upload9', to: 'jpg', maxCredits: 5, idempotencyKey: 'mine-1' });
    const keys = api.requests
      .filter((r) => r.url.endsWith('/v1/conversions'))
      .map((r) => r.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(3);
    expect(keys.at(-1)).toBe('mine-1');
  });

  it('says what a conversion above the credit limit would cost', async () => {
    const api = fakeApi({ credits: 9 });
    const c = client(api.fetch);
    const started = await c.start({ url: 'https://example.com/a.mov', to: 'mp4', maxCredits: 2 });
    const error = await c.finish(started, 60_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConverterStudioError);
    expect(error).toMatchObject({ code: 'overMaxCredits', params: { credits: 9, maxCredits: 2 } });
  });

  it("passes on the API's failure code", async () => {
    const api = fakeApi({ settle: 'failed', failCode: 'outputUnreadable' });
    const c = client(api.fetch);
    const started = await c.start({ url: 'https://example.com/a.heic', to: 'jpg', maxCredits: 5 });
    await expect(c.finish(started, 60_000)).rejects.toMatchObject({ code: 'outputUnreadable' });
  });

  it('gives up waiting after the timeout', async () => {
    const api = fakeApi({ processingPolls: 1_000 });
    const c = client(api.fetch);
    const started = await c.start({ url: 'https://example.com/a.heic', to: 'jpg', maxCredits: 5 });
    await expect(c.finish(started, 1)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('tries again after a rate limit, waiting as long as Retry-After says', async () => {
    const waits: number[] = [];
    const api = fakeApi({
      once: {
        'GET /v1/account': [
          {
            status: 429,
            body: { error: { code: 'tooManyRequests', message: 'Slow down.' } },
            headers: { 'retry-after': '7' },
          },
        ],
      },
    });
    const c = new ConverterStudioClient({
      apiKey: KEY,
      apiUrl: API,
      fetch: api.fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    const account = await c.account();
    expect(account.plan).toBe('pro');
    expect(waits).toEqual([7000]);
    expect(account).not.toHaveProperty('email');
  });

  it('does not retry limits that last for hours', async () => {
    const api = fakeApi({
      once: {
        'POST /v1/uploads': [
          { status: 429, body: { error: { code: 'tooManyPending', message: 'Later.' } } },
        ],
      },
    });
    await expect(
      client(api.fetch).upload({ fileName: 'a.heic', size: 3, stream: streamOf(bytes(3)) }),
    ).rejects.toMatchObject({ code: 'tooManyPending' });
    expect(api.requests).toHaveLength(1);
  });

  it('reads 401 and 402 as a bad key and missing credits, without the key in the message', async () => {
    const api = fakeApi({
      once: {
        'GET /v1/account': [{ status: 401, body: 'not json' }],
        'POST /v1/conversions': [
          {
            status: 402,
            body: {
              error: {
                code: 'notEnoughCredits',
                message: 'Needs 3 credits.',
                params: { needed: 3, balance: 0 },
              },
            },
          },
        ],
      },
    });
    const c = client(api.fetch);
    const auth = (await c.account().catch((e: unknown) => e)) as ConverterStudioError;
    expect(auth).toMatchObject({ code: 'invalidApiKey', status: 401 });
    expect(auth.message).not.toContain(KEY);
    await expect(
      c.start({ url: 'https://example.com/a', to: 'jpg', maxCredits: 1 }),
    ).rejects.toMatchObject({
      code: 'notEnoughCredits',
      params: { needed: 3, balance: 0 },
    });
  });

  it('reports an unreachable API as a network error after retrying', async () => {
    let calls = 0;
    const c = client(async () => {
      calls++;
      throw new TypeError('fetch failed');
    });
    await expect(c.account()).rejects.toMatchObject({ code: 'network' });
    expect(calls).toBe(4);
  });

  it('downloads without the key', async () => {
    const api = fakeApi();
    const response = await client(api.fetch).download(
      'https://api.test/api/jobs/x/download?token=t',
    );
    expect(await response.text()).toBe('converted-bytes');
    expect(api.requests[0]!.headers['authorization']).toBeUndefined();
    expect(api.requests[0]!.headers['user-agent']).toMatch(
      /^directus-extension-converter-studio\//,
    );
    expect(api.requests[0]!.headers['x-converter-studio-client']).toBeUndefined();
  });

  it("names the extension with the package's version on its API calls", async () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(VERSION).toBe(pkg.version);
    expect(USER_AGENT).toBe(`directus-extension-converter-studio/${pkg.version}`);
    const api = fakeApi();
    await client(api.fetch).account();
    expect(api.requests[0]!.url).toBe(`${API}/v1/account`);
    expect(api.requests[0]!.headers['x-converter-studio-client']).toBe(`directus/${pkg.version}`);
  });
});
