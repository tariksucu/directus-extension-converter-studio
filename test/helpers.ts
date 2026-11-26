import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { ConverterStudioClient, type ConversionView } from '../src/lib/client';
import type { AssetsServiceLike, FilesServiceLike } from '../src/lib/convert-file';
import type { FoldersServiceLike } from '../src/lib/folders';
import { readSettings, type Settings } from '../src/lib/settings';
import type { JobServices, NotificationsServiceLike } from '../src/lib/uploads';

export const API = 'https://api.test/api';
export const KEY = 'cvs_live_TESTKEY_never_leaves';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
  json: unknown;
}

export interface FakeApiOptions {
  /** Price of each conversion (credits). */
  credits?: number;
  /** Status the conversion settles in (default `done`). */
  settle?: 'done' | 'failed' | 'quoted';
  /** Error code when `settle` is `failed`. */
  failCode?: string;
  /** Status requests that stay `processing` before it settles. */
  processingPolls?: number;
  /** Answers for given `METHOD path` keys before the normal ones (each used once). */
  once?: Record<
    string,
    Array<{ status: number; body?: unknown; headers?: Record<string, string> }>
  >;
  partBytes?: number;
  /** The converted file's bytes. */
  output?: Uint8Array;
  renewsAt?: string | null;
}

/** A fake Converter Studio API as a `fetch`: records every request, answers like the real one. */
export function fakeApi(options: FakeApiOptions = {}) {
  const requests: RecordedRequest[] = [];
  const uploads = new Map<string, { size: number; received: number; name: string }>();
  const conversions = new Map<string, ConversionView & { polls: number }>();
  const idempotency = new Map<string, { id: string; fingerprint: string }>();
  const once = new Map(Object.entries(options.once ?? {}).map(([k, v]) => [k, [...v]]));
  const output = options.output ?? new TextEncoder().encode('converted-bytes');
  let next = 0;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const body =
      init.body instanceof Uint8Array
        ? init.body
        : typeof init.body === 'string'
          ? new TextEncoder().encode(init.body)
          : null;
    let parsed: unknown = null;
    if (typeof init.body === 'string') parsed = JSON.parse(init.body);
    requests.push({ method, url: input, headers, body, json: parsed });

    const path = url.pathname.replace(/^\/api/, '');
    const scripted = once.get(
      `${method} ${path.replace(/^(\/v1\/(?:uploads|conversions))\/[^/]+/, '$1/:id')}`,
    );
    if (scripted?.length) {
      const answer = scripted.shift()!;
      return json(answer.status, answer.body ?? {}, answer.headers);
    }

    if (method === 'GET' && path === '/v1/account')
      return json(200, {
        email: 'someone@example.com',
        plan: 'pro',
        credits: 10,
        allowance: null,
        packs: 0,
        renewsAt: options.renewsAt ?? null,
        maxFileBytes: 4 * 1024 ** 3,
      });

    if (method === 'POST' && path === '/v1/uploads') {
      const id = `upload${String(++next).padStart(4, '0')}`;
      const request = parsed as { fileName: string; size: number };
      uploads.set(id, { size: request.size, received: 0, name: request.fileName });
      return json(201, {
        id,
        uploadUrl: `https://api.test/api/v1/uploads/${id}?token=upload-token-${id}`,
        method: 'PUT',
        maxBytes: 4 * 1024 ** 3,
        partBytes: options.partBytes ?? 95 * 1024 * 1024,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    }

    const uploadMatch = /^\/v1\/uploads\/([^/]+)$/.exec(path);
    if (method === 'PUT' && uploadMatch) {
      const upload = uploads.get(uploadMatch[1]!);
      if (!upload) return json(404, { error: { code: 'notFound', message: 'Not found.' } });
      const offset = headers['upload-offset'] === undefined ? 0 : Number(headers['upload-offset']);
      if (offset !== upload.received)
        return json(409, {
          error: { code: 'invalidRequest', message: 'Gap.', params: { received: upload.received } },
        });
      upload.received = offset + (body?.byteLength ?? 0);
      if (upload.received >= upload.size)
        return json(200, {
          id: uploadMatch[1],
          status: 'ready',
          file: { name: upload.name, size: upload.received, format: 'heic' },
        });
      return json(200, { id: uploadMatch[1], status: 'partial', received: upload.received });
    }

    if (method === 'POST' && path === '/v1/conversions') {
      const request = parsed as { uploadId?: string; url?: string; to: string; maxCredits: number };
      // Idempotency-Key: the same key and request get the first conversion (200), another
      // request with that key 409; like the API (docs/API.md).
      const key = headers['idempotency-key'];
      const fingerprint = JSON.stringify(parsed);
      const earlier = key ? idempotency.get(key) : undefined;
      if (earlier) {
        if (earlier.fingerprint !== fingerprint)
          return json(409, {
            error: { code: 'idempotencyKeyReused', message: 'Another request used this key.' },
          });
        return json(200, strip(conversions.get(earlier.id)!), { 'idempotent-replayed': 'true' });
      }
      // An upload converted once is gone: a second conversion of it is not found.
      if (request.uploadId && conversions.has(request.uploadId))
        return json(404, { error: { code: 'notFound', message: 'Not found.' } });
      const id = request.uploadId ?? `link${String(++next).padStart(4, '0')}`;
      if (key) idempotency.set(key, { id, fingerprint });
      const view: ConversionView & { polls: number } = {
        id,
        status: 'processing',
        from: 'heic',
        to: request.to,
        inputName: request.uploadId ? (uploads.get(request.uploadId)?.name ?? null) : 'remote.heic',
        inputSize: 100,
        credits: options.credits ?? 1,
        maxCredits: request.maxCredits,
        progress: 0,
        outputName: null,
        outputSize: null,
        downloadUrl: null,
        expiresAt: null,
        error: null,
        polls: 0,
      };
      conversions.set(id, view);
      return json(201, strip(view));
    }

    const conversionMatch = /^\/v1\/conversions\/([^/]+)(\/confirm)?$/.exec(path);
    if (conversionMatch) {
      const view = conversions.get(conversionMatch[1]!);
      if (!view) return json(404, { error: { code: 'notFound', message: 'Not found.' } });
      if (view.status === 'processing' && view.polls++ >= (options.processingPolls ?? 0)) {
        const settle =
          (view.credits ?? 0) > (view.maxCredits ?? 0) ? 'quoted' : (options.settle ?? 'done');
        view.status = settle;
        if (settle === 'done') {
          view.outputName = 'out';
          view.outputSize = output.byteLength;
          view.downloadUrl = `https://api.test/api/jobs/${view.id}/download?token=download-token`;
        }
        if (settle === 'failed')
          view.error = {
            code: options.failCode ?? 'conversionFailed',
            message: 'The conversion failed.',
          };
      }
      return json(200, strip(view));
    }

    if (method === 'GET' && /^\/jobs\/[^/]+\/download$/.test(path))
      return new Response(output as unknown as BodyInit, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });

    return json(404, { error: { code: 'notFound', message: `No route ${method} ${path}` } });
  };

  return { fetch, requests, uploads, conversions };
}

function strip(view: ConversionView & { polls: number }): ConversionView {
  const { polls: _polls, ...rest } = view;
  return { ...rest };
}

export function client(fetch: (input: string, init?: RequestInit) => Promise<Response>) {
  return new ConverterStudioClient({ apiKey: KEY, apiUrl: API, fetch, sleep: async () => {} });
}

export function settings(env: Record<string, unknown> = {}): Settings {
  return readSettings({ CONVERTER_STUDIO_API_KEY: KEY, CONVERTER_STUDIO_API_URL: API, ...env });
}

async function collect(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(chunks));
}

export interface StoredFile {
  row: Record<string, unknown>;
  bytes: Uint8Array;
}

/** In-memory Directus file services, close to Directus's own `uploadOne` behaviour. */
export function fakeDirectus() {
  const files = new Map<string, StoredFile>();
  const folders = new Map<string, Record<string, unknown>>();
  const notifications: Record<string, unknown>[] = [];
  const events: Array<{ key: string; emitted: boolean }> = [];
  const deleted: string[] = [];
  let clock = 0;
  const hooks = { beforeReplace: null as null | ((id: string) => void) };

  const filesService: FilesServiceLike = {
    async readOne(id) {
      const file = files.get(id);
      if (!file) throw new Error('FORBIDDEN');
      return { ...file.row };
    },
    async uploadOne(stream, data, primaryKey, opts) {
      const bytes = await collect(stream);
      const existing = primaryKey ? files.get(primaryKey) : undefined;
      if (primaryKey && hooks.beforeReplace) hooks.beforeReplace(primaryKey);
      const id = existing ? primaryKey! : randomUUID();
      const row = {
        storage: 'local',
        folder: null,
        title: null,
        ...(existing ? existing.row : {}),
        ...data,
        id,
        filesize: bytes.byteLength,
        uploaded_on: new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString(),
      };
      files.set(id, { row, bytes });
      events.push({ key: id, emitted: opts?.emitEvents !== false });
      return id;
    },
    async deleteOne(id) {
      deleted.push(id);
      files.delete(id);
      return id;
    },
  };

  const assetsService: AssetsServiceLike = {
    async getAsset(id) {
      const file = files.get(id);
      if (!file) throw new Error('FORBIDDEN');
      return {
        stream: Readable.from([Buffer.from(file.bytes)]),
        stat: { size: file.bytes.byteLength },
      };
    },
  };

  const foldersService: FoldersServiceLike = {
    async readOne(id) {
      const folder = folders.get(id);
      if (!folder) throw new Error('FORBIDDEN');
      return folder;
    },
    async readByQuery(query) {
      const name = (query as { filter: { _and: Array<{ name?: { _eq: string } }> } }).filter._and[0]
        ?.name?._eq;
      return [...folders.values()].filter((folder) => folder['name'] === name && !folder['parent']);
    },
    async createOne(data) {
      const id = randomUUID();
      folders.set(id, { ...data, id });
      return id;
    },
  };

  const notificationsService: NotificationsServiceLike = {
    async createOne(data) {
      notifications.push(data);
      return 1;
    },
  };

  const services: JobServices = {
    files: filesService,
    assets: assetsService,
    folders: foldersService,
    notifications: notificationsService,
  };

  function addFile(
    name: string,
    type: string,
    bytes = new TextEncoder().encode(`bytes of ${name}`),
  ) {
    const id = randomUUID();
    files.set(id, {
      row: {
        id,
        filename_download: name,
        title: name.replace(/\.[^.]+$/, ''),
        type,
        filesize: bytes.byteLength,
        folder: null,
        storage: 'local',
        uploaded_on: new Date(Date.UTC(2025, 0, 1)).toISOString(),
      },
      bytes,
    });
    return id;
  }

  return { files, folders, notifications, events, deleted, services, addFile, hooks };
}

export const quietLogger = () => {
  const lines: Array<{ level: string; message: string }> = [];
  return {
    lines,
    info: (message: string) => void lines.push({ level: 'info', message }),
    warn: (message: string) => void lines.push({ level: 'warn', message }),
    error: (message: string) => void lines.push({ level: 'error', message }),
  };
};
