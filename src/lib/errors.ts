/**
 * Why a conversion did not happen, as a fixed list of codes (never free text), so Flows can branch
 * on `$last.code` and the logs say what went wrong without carrying file contents or keys.
 */

/** Codes Converter Studio's API sends (`{ error: { code, message } }`) that matter here. */
export const API_ERROR_CODES = [
  'notEnoughCredits',
  'dailyLimit',
  'monthlyLimit',
  'invalidApiKey',
  'fileTooLarge',
  'durationTooLong',
  'sizeTooSmall',
  'unsupportedConversion',
  'uploadFailed',
  'conversionFailed',
  'outputEmpty',
  'outputWrongFormat',
  'outputUnreadable',
  'fileExpired',
  'serverBusy',
  'tooManyRequests',
  'tooManyPending',
  'tooManyUnconverted',
  'invalidRequest',
  'invalidUrl',
  'remoteUnsupported',
  'remoteNotFound',
  'remoteFailed',
  'noAudio',
  'noText',
  'noPages',
  'passwordNeeded',
  'wrongPassword',
  'notFound',
  'idempotencyKeyReused',
] as const;

/** Codes of the extension's own. */
export const EXTENSION_ERROR_CODES = [
  /** No API key in the environment (`CONVERTER_STUDIO_API_KEY`). */
  'notConfigured',
  /** The operation's options are not usable (no file and no URL, an unknown format…). */
  'invalidOptions',
  /** The Directus file does not exist, or its contents cannot be read from storage. */
  'sourceNotFound',
  /** The file is empty. */
  'sourceEmpty',
  /** The file's format is not one Converter Studio reads. */
  'unrecognizedFormat',
  /** The file already is in the target format. */
  'alreadyTarget',
  /** The conversion costs more credits than allowed; it was left unconfirmed and costs nothing. */
  'overMaxCredits',
  /** The conversion did not finish in time (it goes on at Converter Studio). */
  'timeout',
  /** Converter Studio could not be reached. */
  'network',
  /** The upload to Converter Studio did not arrive whole. */
  'uploadIncomplete',
  /** The converted file could not be downloaded. */
  'resultDownloadFailed',
  /** The converted file could not be saved in Directus. */
  'storageFailed',
  /** The file was changed or deleted while it was being converted; nothing was replaced. */
  'fileChanged',
  /** Automatic conversions are paused (no credits left, or the key does not work). */
  'paused',
  /** Anything else. */
  'unknown',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
export type ExtensionErrorCode = (typeof EXTENSION_ERROR_CODES)[number];
export type ErrorCode = ApiErrorCode | ExtensionErrorCode;

const KNOWN = new Set<string>([...API_ERROR_CODES, ...EXTENSION_ERROR_CODES]);

export const toErrorCode = (code: unknown): ErrorCode =>
  typeof code === 'string' && KNOWN.has(code) ? (code as ErrorCode) : 'unknown';

/** What kind of trouble a code means for the conversions that come after it. */
export type ErrorKind =
  /** The account has no credits left: pause, keep the originals. */
  | 'credits'
  /** The API key is missing or does not work: pause. */
  | 'auth'
  /** Busy or unreachable for now: worth trying again later. */
  | 'transient'
  /** Something about this one file: other files can still go ahead. */
  | 'file';

export function errorKind(code: ErrorCode): ErrorKind {
  switch (code) {
    case 'notEnoughCredits':
    case 'dailyLimit':
    case 'monthlyLimit':
      return 'credits';
    case 'invalidApiKey':
    case 'notConfigured':
      return 'auth';
    case 'serverBusy':
    case 'tooManyRequests':
    case 'tooManyPending':
    case 'tooManyUnconverted':
    case 'network':
    case 'timeout':
    case 'paused':
      return 'transient';
    default:
      return 'file';
  }
}

/** Plain-English words for each code, for logs, notifications and Flow results. */
export const ERROR_TEXT: Record<ErrorCode, string> = {
  notEnoughCredits: 'Not enough credits left on the Converter Studio account.',
  dailyLimit: "The Converter Studio account's daily credits are used up.",
  monthlyLimit: "The Converter Studio account's monthly credits are used up.",
  invalidApiKey: 'The Converter Studio API key does not work (wrong or deleted).',
  fileTooLarge: 'The file is larger than the Converter Studio plan allows.',
  durationTooLong: 'The video is too long for the size limit that was asked for.',
  sizeTooSmall: 'The size limit that was asked for is too small for this file.',
  unsupportedConversion: 'Converter Studio cannot convert this file to the chosen format.',
  uploadFailed: 'The file could not be uploaded to Converter Studio.',
  conversionFailed: 'The conversion failed; no credits were charged.',
  outputEmpty: 'The conversion produced an empty file; no credits were charged.',
  outputWrongFormat: 'The conversion produced the wrong format; no credits were charged.',
  outputUnreadable: 'The conversion produced a damaged file; no credits were charged.',
  fileExpired: 'The converted file expired before it was downloaded.',
  serverBusy: 'Converter Studio is busy; try again in a few minutes.',
  tooManyRequests: 'Too many requests to Converter Studio; try again in a minute.',
  tooManyPending: 'Too many uploads are waiting at Converter Studio; try again later.',
  tooManyUnconverted: 'Uploads to Converter Studio are paused for a while; try again later.',
  invalidRequest: 'Converter Studio did not accept the request (check the options).',
  invalidUrl: 'Converter Studio cannot download from this URL (it must be a public link).',
  remoteUnsupported: 'Converter Studio cannot download from this kind of link.',
  remoteNotFound: 'The URL does not lead to a file anyone can download.',
  remoteFailed: 'Converter Studio could not download the file from the URL.',
  noAudio: 'The file has no sound to convert.',
  noText: 'No text was found in the file.',
  noPages: 'None of the pages asked for are in the file.',
  passwordNeeded: 'The file is locked with a password.',
  wrongPassword: 'The password does not open the file.',
  notFound: 'Converter Studio no longer has this conversion.',
  idempotencyKeyReused: 'Converter Studio already started a different conversion for this request.',
  notConfigured: 'No Converter Studio API key is set (CONVERTER_STUDIO_API_KEY).',
  invalidOptions: "The operation's options are not usable.",
  sourceNotFound: 'The Directus file does not exist or cannot be read.',
  sourceEmpty: 'The file is empty.',
  unrecognizedFormat: 'The file is not in a format Converter Studio reads.',
  alreadyTarget: 'The file already is in the target format.',
  overMaxCredits: 'The conversion costs more credits than allowed; nothing was charged.',
  timeout: 'The conversion did not finish in time.',
  network: 'Converter Studio could not be reached.',
  uploadIncomplete: 'The upload to Converter Studio did not arrive whole.',
  resultDownloadFailed: 'The converted file could not be downloaded from Converter Studio.',
  storageFailed: 'The converted file could not be saved in Directus.',
  fileChanged:
    'The file changed or was deleted while it was being converted; nothing was replaced.',
  paused: 'Automatic conversions are paused for a while.',
  unknown: 'Something went wrong.',
};

/** An error from Converter Studio or from the extension's own checks, with a code from the list. */
export class ConverterStudioError extends Error {
  readonly code: ErrorCode;
  readonly status: number | null;
  /** Seconds to wait before trying again, when the server said so (`Retry-After`). */
  readonly retryAfter: number | null;
  /** The API's parameters for the message (`needed`, `balance`, `maxSize`…), when it sent them. */
  readonly params: Record<string, string | number> | null;

  constructor(
    code: ErrorCode,
    message: string = ERROR_TEXT[code],
    options: {
      status?: number | null;
      retryAfter?: number | null;
      params?: Record<string, string | number> | null;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = 'ConverterStudioError';
    this.code = code;
    this.status = options.status ?? null;
    this.retryAfter = options.retryAfter ?? null;
    this.params = options.params ?? null;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }

  get kind(): ErrorKind {
    return errorKind(this.code);
  }
}

/** Any thrown value as a ConverterStudioError (unknown ones become `unknown`). */
export function asConverterStudioError(error: unknown): ConverterStudioError {
  if (error instanceof ConverterStudioError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ConverterStudioError('unknown', message, { cause: error });
}
