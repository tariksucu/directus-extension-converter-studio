import { randomUUID } from 'node:crypto';
import { version } from '../../package.json';
import { ConverterStudioError, ERROR_TEXT, toErrorCode, type ErrorCode } from './errors';

/**
 * A small client for Converter Studio's public REST API (https://converter.studio/developers):
 * upload a file (in parts when it is large), convert it, wait for the result and download it.
 * No dependencies: it uses the `fetch` of Node 22+.
 *
 * The API key only goes to the API's own address. Upload and download links carry their own
 * one-time tokens, so the key is never sent with them, and it never appears in an error message.
 */

/** The package's version, from its package.json (the build keeps only this field of it). */
export const VERSION: string = version;
export const USER_AGENT = `directus-extension-converter-studio/${VERSION}`;
/** Names this extension on its API calls (Converter Studio's statistics of its connectors). */
export const CLIENT_HEADER = { 'X-Converter-Studio-Client': `directus/${VERSION}` };
export const DEFAULT_API_URL = 'https://converter.studio/api';
/** One upload request carries at most this much when the API does not say (the CDN stops at 100 MB). */
export const DEFAULT_PART_BYTES = 95 * 1024 * 1024;
/** The longest a single status request waits on the server (the API allows 60 seconds). */
const LONG_POLL_SECONDS = 50;
/** The longest file name the API takes. */
const MAX_NAME_LENGTH = 255;

export type ConversionStatus =
  | 'fetching'
  | 'waiting_for_upload'
  | 'measuring'
  | 'quoted'
  | 'queued'
  | 'processing'
  | 'done'
  | 'failed'
  | 'expired'
  | 'canceled';

/** A conversion as the API shows it (`GET /v1/conversions/:id`). */
export interface ConversionView {
  id: string;
  status: ConversionStatus;
  from: string | null;
  to: string | null;
  inputName: string | null;
  inputSize: number | null;
  credits: number | null;
  maxCredits: number | null;
  progress: number | null;
  outputName: string | null;
  outputSize: number | null;
  downloadUrl: string | null;
  expiresAt: string | null;
  error: { code: string; message: string; params?: Record<string, string | number> } | null;
  next?: string;
}

export interface UploadSlot {
  id: string;
  uploadUrl: string;
  maxBytes: number;
  partBytes: number;
  expiresAt: string;
}

type UploadReceipt =
  | { id: string; status: 'ready'; file: { name: string; size: number; format: string | null } }
  | { id: string; status: 'partial'; received: number };

/** The account behind the API key (`GET /v1/account`), without its e-mail address. */
export interface AccountView {
  plan: string;
  credits: number;
  allowance: { used: number; limit: number; per: 'day' | 'month' } | null;
  packs: number;
  renewsAt: string | null;
  maxFileBytes: number;
}

export interface StartConversion {
  /** An upload's id (`upload()`), or… */
  uploadId?: string;
  /** …a public link the API downloads the file from. */
  url?: string;
  to: string;
  options?: Record<string, unknown>;
  /** Goes ahead on its own up to this many credits; a dearer conversion waits, unconfirmed. */
  maxCredits: number;
  /**
   * Makes the request safe to send again (`Idempotency-Key`, kept 24 hours): the same key and
   * the same request get the conversion the first one started, never a second one or a second
   * charge. Without it, each call gets a key of its own, so a request sent again after a lost
   * answer (a retry below) gets the conversion it already started.
   */
  idempotencyKey?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  apiKey: string;
  /** `https://converter.studio/api`, or the address of a test server. */
  apiUrl?: string;
  fetch?: FetchLike;
  /** How often a busy or unreachable API is tried again (default 3). */
  retries?: number;
  /** Waits between tries; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Extra words for the User-Agent (the Directus version, for example). */
  userAgent?: string;
}

const SETTLED: ReadonlySet<ConversionStatus> = new Set([
  'done',
  'failed',
  'expired',
  'canceled',
  'quoted',
]);
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How long one request of an upload may take: two minutes, plus two seconds a megabyte. */
const partTimeout = (bytes: number) => 120_000 + Math.ceil(bytes / 1_000_000) * 2000;

/** "1 credit", "3 credits". */
export const credits = (n: number | null | undefined): string =>
  n === null || n === undefined
    ? 'an unknown number of credits'
    : `${n} credit${n === 1 ? '' : 's'}`;

/** A file name the API takes: at most 255 characters, keeping its extension. */
export function uploadName(name: string): string {
  const trimmed = name.replace(/[\r\n\0]/g, '').trim() || 'file';
  if (trimmed.length <= MAX_NAME_LENGTH) return trimmed;
  const dot = trimmed.lastIndexOf('.');
  const extension = dot > 0 && trimmed.length - dot <= 16 ? trimmed.slice(dot) : '';
  return trimmed.slice(0, MAX_NAME_LENGTH - extension.length) + extension;
}

type Chunk = Uint8Array | string;

const toBytes = (chunk: Chunk): Uint8Array =>
  typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === length) return chunks[0]!;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Cuts a stream into parts of `partBytes` (the last one may be shorter). */
export async function* partsOf(
  stream: AsyncIterable<Chunk>,
  partBytes: number,
): AsyncGenerator<Uint8Array> {
  let chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    let data = toBytes(chunk);
    while (data.byteLength > 0) {
      const take = Math.min(partBytes - length, data.byteLength);
      chunks.push(data.subarray(0, take));
      length += take;
      data = data.subarray(take);
      if (length === partBytes) {
        yield concat(chunks, length);
        chunks = [];
        length = 0;
      }
    }
  }
  if (length > 0) yield concat(chunks, length);
}

export class ConverterStudioClient {
  private readonly apiKey: string;
  readonly apiUrl: string;
  private readonly fetch: FetchLike;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly userAgent: string;

  constructor(options: ClientOptions) {
    this.apiKey = options.apiKey;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.retries = options.retries ?? 3;
    this.sleep = options.sleep ?? defaultSleep;
    this.userAgent = options.userAgent ? `${USER_AGENT} ${options.userAgent}` : USER_AGENT;
  }

  /** The account's plan and credits. */
  async account(): Promise<AccountView> {
    const body = await this.json<AccountView & { email?: string }>('GET', '/v1/account');
    return {
      plan: body.plan,
      credits: body.credits,
      allowance: body.allowance ?? null,
      packs: body.packs ?? 0,
      renewsAt: body.renewsAt ?? null,
      maxFileBytes: body.maxFileBytes,
    };
  }

  /**
   * Uploads a file's bytes: an upload slot (`POST /v1/uploads`, which checks the plan's size limit
   * before anything is sent), then the bytes in one request, or in parts of the slot's
   * `partBytes` with `Upload-Offset` for a larger file. Returns the upload's id.
   */
  async upload(input: {
    fileName: string;
    size: number;
    stream: AsyncIterable<Chunk>;
  }): Promise<{ id: string; format: string | null }> {
    if (!(input.size > 0)) throw new ConverterStudioError('sourceEmpty');
    const slot = await this.json<UploadSlot>('POST', '/v1/uploads', {
      fileName: uploadName(input.fileName),
      size: input.size,
    });
    const partBytes = slot.partBytes > 0 ? slot.partBytes : DEFAULT_PART_BYTES;
    const inParts = input.size > partBytes;
    let offset = 0;
    for await (const part of partsOf(input.stream, partBytes)) {
      const receipt = await this.sendPart(slot.uploadUrl, part, inParts ? offset : null);
      offset += part.byteLength;
      if (receipt.status === 'ready') {
        if (offset !== input.size) break;
        return { id: slot.id, format: receipt.file.format };
      }
      if (receipt.received !== offset) break;
    }
    throw new ConverterStudioError(
      'uploadIncomplete',
      `Converter Studio received a different number of bytes than the file has (${input.size}).`,
    );
  }

  /** Starts a conversion of an upload or a link. */
  start(input: StartConversion): Promise<ConversionView> {
    return this.json<ConversionView>(
      'POST',
      '/v1/conversions',
      {
        ...(input.uploadId ? { uploadId: input.uploadId } : { url: input.url }),
        to: input.to,
        ...(input.options && Object.keys(input.options).length ? { options: input.options } : {}),
        maxCredits: input.maxCredits,
      },
      60_000,
      { 'Idempotency-Key': input.idempotencyKey ?? `directus-${randomUUID()}` },
    );
  }

  /** A conversion's status; with `waitSeconds`, waits on the server until it changes. */
  get(id: string, waitSeconds = 0): Promise<ConversionView> {
    const query = waitSeconds > 0 ? `?wait=${Math.min(60, Math.ceil(waitSeconds))}` : '';
    return this.json<ConversionView>(
      'GET',
      `/v1/conversions/${encodeURIComponent(id)}${query}`,
      undefined,
      (waitSeconds + 30) * 1000,
    );
  }

  /** Goes ahead with a conversion that cost more than its `maxCredits` (status `quoted`). */
  confirm(id: string): Promise<ConversionView> {
    return this.json<ConversionView>('POST', `/v1/conversions/${encodeURIComponent(id)}/confirm`);
  }

  /**
   * Waits until a conversion is done, failed, expired, canceled or quoted, and returns it when it
   * is done. Each status request waits on the server until something changes, so a finished
   * conversion is seen at once.
   */
  async finish(start: ConversionView, timeoutMs: number): Promise<ConversionView> {
    const deadline = Date.now() + timeoutMs;
    let view = start;
    while (!SETTLED.has(view.status)) {
      const left = deadline - Date.now();
      if (left <= 0)
        throw new ConverterStudioError(
          'timeout',
          `The conversion did not finish in ${Math.round(timeoutMs / 1000)} s (it goes on at Converter Studio as ${view.id}).`,
          { params: { id: view.id } },
        );
      view = await this.get(
        view.id,
        Math.max(1, Math.min(LONG_POLL_SECONDS, Math.floor(left / 1000))),
      );
    }
    if (view.status === 'quoted')
      throw new ConverterStudioError(
        'overMaxCredits',
        `The conversion costs ${credits(view.credits)}, more than the ${view.maxCredits ?? 0} allowed; it was not started and nothing was charged.`,
        { params: { id: view.id, credits: view.credits ?? 0, maxCredits: view.maxCredits ?? 0 } },
      );
    if (view.status !== 'done' || !view.downloadUrl) {
      const code: ErrorCode =
        view.status === 'expired'
          ? 'fileExpired'
          : toErrorCode(view.error?.code ?? 'conversionFailed');
      throw new ConverterStudioError(
        code === 'unknown' ? 'conversionFailed' : code,
        view.error?.message ?? `The conversion ${view.status}.`,
        { params: view.error?.params ?? null },
      );
    }
    return view;
  }

  /** The converted file (a response whose body streams it). The link carries its own token. */
  async download(downloadUrl: string, timeoutMs = 30 * 60_000): Promise<Response> {
    const response = await this.send(
      downloadUrl,
      { method: 'GET', signal: AbortSignal.timeout(timeoutMs) },
      'resultDownloadFailed',
    );
    if (!response.body)
      throw new ConverterStudioError('resultDownloadFailed', 'The converted file was empty.');
    return response;
  }

  /**
   * Sends one request of an upload. A part is sent again after a lost connection, a rate limit or
   * a busy server: the API overwrites what arrived of it before.
   */
  private async sendPart(
    uploadUrl: string,
    bytes: Uint8Array,
    offset: number | null,
  ): Promise<UploadReceipt> {
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (offset !== null) headers['Upload-Offset'] = String(offset);
    const response = await this.send(
      uploadUrl,
      { method: 'PUT', headers, body: bytes as unknown as BodyInit },
      'uploadFailed',
      partTimeout(bytes.byteLength),
    );
    return (await response.json()) as UploadReceipt;
  }

  /** A request to the API with the key; its JSON body, or a ConverterStudioError. */
  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> {
    const response = await this.send(
      `${this.apiUrl}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...CLIENT_HEADER,
          ...extraHeaders,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      'network',
      timeoutMs,
    );
    try {
      return (await response.json()) as T;
    } catch (cause) {
      throw new ConverterStudioError(
        'serverBusy',
        'Converter Studio sent an answer that is not JSON.',
        {
          status: response.status,
          cause,
        },
      );
    }
  }

  /** Sends a request, trying again while the API is busy or unreachable. */
  private async send(
    url: string,
    init: RequestInit,
    failure: ErrorCode,
    timeoutMs?: number,
  ): Promise<Response> {
    const headers = {
      'User-Agent': this.userAgent,
      ...(init.headers as Record<string, string> | undefined),
    };
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetch(url, {
          ...init,
          headers,
          redirect: 'follow',
          ...(timeoutMs && !init.signal ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        });
      } catch (cause) {
        if (attempt < this.retries) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new ConverterStudioError(
          failure === 'resultDownloadFailed' || failure === 'uploadFailed' ? failure : 'network',
          ERROR_TEXT.network,
          { cause },
        );
      }
      if (response.ok) return response;
      const error = await readError(response);
      // Uploads waiting or left unconverted are counted over hours: trying again soon cannot help.
      const lasting = error.code === 'tooManyPending' || error.code === 'tooManyUnconverted';
      if (RETRY_STATUS.has(response.status) && attempt < this.retries && !lasting) {
        const wait = error.retryAfter !== null ? error.retryAfter * 1000 : 1000 * 2 ** attempt;
        await this.sleep(Math.min(wait, 30_000));
        continue;
      }
      throw error.code === 'unknown' && failure !== 'network'
        ? new ConverterStudioError(failure, error.message, { status: response.status })
        : error;
    }
  }
}

async function readError(response: Response): Promise<ConverterStudioError> {
  const header = response.headers.get('retry-after');
  const retryAfter = header && /^\d+$/.test(header) ? Number(header) : null;
  let code: unknown;
  let message = `Converter Studio answered ${response.status}.`;
  let params: Record<string, string | number> | null = null;
  try {
    const body = (await response.json()) as {
      error?: { code?: unknown; message?: unknown; params?: unknown };
    };
    code = body.error?.code;
    if (typeof body.error?.message === 'string') message = body.error.message;
    if (body.error?.params && typeof body.error.params === 'object')
      params = body.error.params as Record<string, string | number>;
  } catch {
    // Not JSON (a proxy's error page): the status says enough.
  }
  let errorCode = toErrorCode(code);
  if (errorCode === 'unknown') {
    if (response.status === 401) errorCode = 'invalidApiKey';
    else if (response.status === 402) errorCode = 'notEnoughCredits';
    else if (response.status === 413) errorCode = 'fileTooLarge';
    else if (response.status === 429) errorCode = 'tooManyRequests';
    else if (response.status >= 500) errorCode = 'serverBusy';
  }
  return new ConverterStudioError(errorCode, message, {
    status: response.status,
    retryAfter,
    params,
  });
}
