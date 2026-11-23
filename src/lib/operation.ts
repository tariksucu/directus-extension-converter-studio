import { ConverterStudioClient } from './client';
import { convertFile, type ConvertOutcome, type DirectusServices } from './convert-file';
import { ConverterStudioError, asConverterStudioError, type ErrorCode } from './errors';
import { isFormat } from './formats';
import { originalsFolder, type FoldersServiceLike } from './folders';
import type { Settings } from './settings';

/** The Flow operation's options, after Directus filled in `{{ … }}` from the data chain. */
export interface OperationOptions {
  file?: unknown;
  url?: unknown;
  to?: unknown;
  result?: unknown;
  folder?: unknown;
  keepOriginal?: unknown;
  options?: unknown;
  maxCredits?: unknown;
  timeout?: unknown;
  permissions?: unknown;
}

export interface ParsedOptions {
  fileId: string | null;
  url: string | null;
  to: string;
  result: 'new' | 'replace';
  /** The folder for a new file; `null`: the root of the File Library (as the folder picker shows it). */
  folder: string | null;
  keepOriginal: boolean;
  options: Record<string, unknown> | undefined;
  maxCredits: number;
  timeoutMs: number;
  permissions: '$full' | '$trigger';
}

/** What the operation puts in the data chain when it fails (the reject path's `$last`). */
export interface OperationFailure {
  code: ErrorCode;
  message: string;
  conversion?: string;
  credits?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TIMEOUT_SECONDS = 600;

const invalid = (message: string) => new ConverterStudioError('invalidOptions', message);

/** A file id from a value: a uuid, or a file object with one (`{{ $trigger.payload.image }}`). */
function fileIdOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const id =
    typeof value === 'object' && !Array.isArray(value) ? (value as { id?: unknown }).id : value;
  const text = typeof id === 'string' ? id.trim() : '';
  if (!UUID.test(text))
    throw invalid(
      `"File" must be a Directus file id (a UUID), not "${String(text || id).slice(0, 80)}".`,
    );
  return text.toLowerCase();
}

function optionsOf(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw invalid('"Conversion options" must be a JSON object, for example {"quality": "high"}.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw invalid('"Conversion options" must be a JSON object, for example {"quality": "high"}.');
  return Object.keys(parsed).length ? (parsed as Record<string, unknown>) : undefined;
}

function wholeNumber(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max)
    throw invalid(`"${name}" must be a whole number from ${min} to ${max}.`);
  return number;
}

export function parseOptions(raw: OperationOptions, settings: Settings): ParsedOptions {
  const fileId = fileIdOf(raw.file);
  const urlText = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (fileId && urlText) throw invalid('Give a file or a URL, not both.');
  if (!fileId && !urlText) throw invalid('Give the file to convert (its id) or a URL.');
  let url: string | null = null;
  if (urlText) {
    let parsed: URL;
    try {
      parsed = new URL(urlText);
    } catch {
      throw invalid('"URL" is not a valid link.');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      throw invalid('"URL" must be an http or https link.');
    url = parsed.toString();
  }
  const to = typeof raw.to === 'string' ? raw.to.trim().toLowerCase().replace(/^\./, '') : '';
  const target = to === 'jpeg' ? 'jpg' : to;
  if (!isFormat(target))
    throw invalid(
      `"Convert to" must be a Converter Studio format id, such as jpg, mp4 or pdf (not "${to}").`,
    );
  const result = raw.result === 'replace' ? 'replace' : 'new';
  if (result === 'replace' && !fileId)
    throw invalid('Only a Directus file can be replaced, not a URL.');
  let folder: string | null = null;
  if (raw.folder !== undefined && raw.folder !== null && raw.folder !== '') {
    const text = String(raw.folder).trim();
    if (!UUID.test(text)) throw invalid('"Folder" must be a folder id.');
    folder = text.toLowerCase();
  }
  return {
    fileId,
    url,
    to: target,
    result,
    folder,
    keepOriginal: raw.keepOriginal !== false && raw.keepOriginal !== 'false',
    options: optionsOf(raw.options),
    maxCredits: wholeNumber(raw.maxCredits, 'Credit limit', settings.maxCredits, 0, 100_000),
    timeoutMs: wholeNumber(raw.timeout, 'Timeout', DEFAULT_TIMEOUT_SECONDS, 10, 6 * 3600) * 1000,
    permissions: raw.permissions === '$trigger' ? '$trigger' : '$full',
  };
}

/** The operation's result in the data chain (`$last`). */
export interface OperationResult extends ConvertOutcome {
  source: string;
}

/** Runs the operation; throws an `OperationFailure` (a plain object) for the reject path. */
export async function runOperation(
  raw: OperationOptions,
  settings: Settings,
  services: (
    permissions: '$full' | '$trigger',
  ) => Promise<DirectusServices & { folders: FoldersServiceLike }>,
  client?: ConverterStudioClient,
): Promise<OperationResult> {
  try {
    if (!settings.apiKey) throw new ConverterStudioError('notConfigured');
    const options = parseOptions(raw, settings);
    const directus = await services(options.permissions);
    const api =
      client ?? new ConverterStudioClient({ apiKey: settings.apiKey, apiUrl: settings.apiUrl });
    const outcome = await convertFile(directus, api, {
      ...(options.fileId ? { fileId: options.fileId } : { url: options.url! }),
      to: options.to,
      ...(options.options ? { options: options.options } : {}),
      maxCredits: options.maxCredits,
      timeoutMs: options.timeoutMs,
      emitEvents: false,
      result:
        options.result === 'replace'
          ? {
              mode: 'replace',
              originalsFolder: options.keepOriginal
                ? await originalsFolder(directus.folders, settings)
                : false,
            }
          : { mode: 'new', folder: options.folder },
    });
    return { ...outcome, source: options.fileId ?? options.url! };
  } catch (thrown) {
    throw failure(thrown);
  }
}

/** A thrown error as the plain object Directus keeps in the data chain (an Error's message would be lost). */
export function failure(thrown: unknown): OperationFailure {
  const error = asConverterStudioError(thrown);
  const out: OperationFailure = { code: error.code, message: error.message };
  const id = error.params?.['id'];
  if (typeof id === 'string') out.conversion = id;
  const credits = error.params?.['credits'];
  if (typeof credits === 'number') out.credits = credits;
  return out;
}
