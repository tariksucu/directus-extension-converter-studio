import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { ConversionView, ConverterStudioClient } from './client';
import { ConverterStudioError, ERROR_TEXT, asConverterStudioError } from './errors';
import { formatOf, mimeOf, outputName } from './formats';
import { NO_PROGRESS, type ConvertProgress } from './queue';

/**
 * Converting a Directus file (or a link) with Converter Studio and saving the result in Directus,
 * with Directus's own services, so it works with every storage driver (local, S3, GCS, Azure…).
 */

/** The fields of a `directus_files` row this extension reads. */
export interface DirectusFile {
  id: string;
  filename_download: string | null;
  title: string | null;
  type: string | null;
  filesize: number | string | null;
  folder: string | null;
  storage: string;
  uploaded_on: string | null;
}

export const FILE_FIELDS = [
  'id',
  'filename_download',
  'title',
  'type',
  'filesize',
  'folder',
  'storage',
  'uploaded_on',
] as const;

/** The parts of Directus's services used here (`context.services`, built with a schema). */
export interface FilesServiceLike {
  readOne(id: string, query?: { fields?: string[] }): Promise<Record<string, unknown>>;
  uploadOne(
    stream: Readable,
    data: Record<string, unknown>,
    primaryKey?: string,
    opts?: { emitEvents?: boolean },
  ): Promise<string | number>;
  deleteOne(id: string): Promise<unknown>;
}

export interface AssetsServiceLike {
  getAsset(id: string): Promise<{ stream: Readable; stat?: { size?: number } }>;
}

export interface DirectusServices {
  files: FilesServiceLike;
  assets: AssetsServiceLike;
}

/** Where the converted file goes. */
export type ResultTarget =
  /** A new file; `folder: undefined` puts it in the source's folder, `null` at the root. */
  | { mode: 'new'; folder?: string | null }
  /**
   * The source file gets the converted contents and keeps its id, so every item and link that
   * uses it follows. With `originalsFolder`, the original is first saved there as a file of its own.
   */
  | { mode: 'replace'; originalsFolder: string | null | false };

export interface ConvertRequest {
  /** A Directus file id, or… */
  fileId?: string;
  /** …a public link to a file. */
  url?: string;
  to: string;
  options?: Record<string, unknown>;
  maxCredits: number;
  timeoutMs: number;
  result: ResultTarget;
  /**
   * Whether saving the converted file fires `files.upload` for other hooks and Flows. The upload
   * hook does (other extensions then see the JPG); the Flow operation does not, like Directus's
   * own AI image operation, so a Flow on uploads cannot start itself again.
   */
  emitEvents: boolean;
  /**
   * How far an earlier try of this conversion got (the upload hook, after a restart): its
   * conversion is picked up instead of being started, and paid for, again. Ignored when the file
   * changed since.
   */
  resume?: ConvertProgress | null;
  /** Told how far the conversion got, so it can be picked up after a restart. */
  onProgress?: (progress: ConvertProgress) => Promise<void>;
}

export interface ConvertOutcome {
  /** The converted file's id in Directus (the source's own id when it was replaced). */
  file: string;
  /** The kept original's id (replace mode), or `null`. */
  original: string | null;
  replaced: boolean;
  name: string;
  type: string;
  size: number | null;
  conversion: {
    id: string;
    from: string | null;
    to: string | null;
    credits: number | null;
  };
}

const asFile = (row: Record<string, unknown>): DirectusFile => ({
  id: String(row['id']),
  filename_download: (row['filename_download'] as string | null) ?? null,
  title: (row['title'] as string | null) ?? null,
  type: (row['type'] as string | null) ?? null,
  filesize: (row['filesize'] as number | string | null) ?? null,
  folder: (row['folder'] as string | null) ?? null,
  storage: String(row['storage'] ?? ''),
  uploaded_on: (row['uploaded_on'] as string | null) ?? null,
});

/** A Directus file, or `sourceNotFound`. */
export async function readFile(files: FilesServiceLike, id: string): Promise<DirectusFile> {
  try {
    return asFile(await files.readOne(id, { fields: [...FILE_FIELDS] }));
  } catch (cause) {
    throw new ConverterStudioError(
      'sourceNotFound',
      `The Directus file ${id} does not exist or cannot be read.`,
      {
        cause,
      },
    );
  }
}

async function openAsset(assets: AssetsServiceLike, id: string): Promise<Readable> {
  try {
    return (await assets.getAsset(id)).stream;
  } catch (cause) {
    throw new ConverterStudioError(
      'sourceNotFound',
      `The contents of the Directus file ${id} cannot be read from storage.`,
      { cause },
    );
  }
}

/** A Directus error's own words, for the log (Directus's messages carry no secrets). */
const reason = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).slice(0, 300) || 'no reason given';

/** A file's version: a file replaced by another upload has another one. */
export function versionOf(file: DirectusFile): string {
  const time = file.uploaded_on ? new Date(file.uploaded_on).getTime() : NaN;
  return `${Number.isFinite(time) ? time : (file.uploaded_on ?? '')}|${file.filesize ?? ''}`.slice(
    0,
    100,
  );
}

/** The key that makes starting the conversion of an upload safe to repeat (24 hours). */
export const idempotencyKeyFor = (uploadId: string) => `directus-upload-${uploadId}`;

/** A conversion as Converter Studio shows it now, or `null` when it no longer has it. */
async function lookUp(client: ConverterStudioClient, id: string): Promise<ConversionView | null> {
  try {
    return await client.get(id);
  } catch (thrown) {
    if (asConverterStudioError(thrown).code === 'notFound') return null;
    throw thrown;
  }
}

/** The file's name without its extension, for a new file's title. */
const titleOf = (name: string) =>
  name
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .trim() || name;

/** Converts a Directus file or a link and saves the result in Directus. */
export async function convertFile(
  services: DirectusServices,
  client: ConverterStudioClient,
  request: ConvertRequest,
): Promise<ConvertOutcome> {
  let source: DirectusFile | null = null;
  let started: ConversionView | null = null;
  const deadline = Date.now() + request.timeoutMs;
  let progress: ConvertProgress = { ...NO_PROGRESS };
  const save = async (change: Partial<ConvertProgress>) => {
    progress = { ...progress, ...change };
    await request.onProgress?.(progress);
  };

  if (request.fileId) {
    source = await readFile(services.files, request.fileId);
    const from = formatOf(source.filename_download, source.type);
    if (from === request.to) throw new ConverterStudioError('alreadyTarget');
    const size = Number(source.filesize);
    if (!(size > 0)) throw new ConverterStudioError('sourceEmpty');
    const version = versionOf(source);
    const startUpload = (uploadId: string) =>
      client.start({
        uploadId,
        to: request.to,
        ...(request.options ? { options: request.options } : {}),
        maxCredits: request.maxCredits,
        idempotencyKey: idempotencyKeyFor(uploadId),
      });

    // Picked up after a restart: the conversion already started (and paid for), or the upload
    // that was about to be converted. Work done for a version of the file since replaced is
    // dropped, with the original kept for it.
    const earlier = request.resume;
    if (earlier && earlier.version === version) {
      progress = { ...earlier };
      if (earlier.conversionId) started = await lookUp(client, earlier.conversionId);
      if (!started && earlier.uploadId) {
        try {
          // The same key: the conversion started before, if the lost answer was the only trouble.
          started = await startUpload(earlier.uploadId);
        } catch (thrown) {
          const code = asConverterStudioError(thrown).code;
          if (code !== 'notFound' && code !== 'idempotencyKeyReused') throw thrown;
          // Converted already (the key may have expired, or the settings changed), or the upload
          // expired unconverted: then it is uploaded again.
          started = await lookUp(client, earlier.uploadId);
        }
      }
      if (!started) progress = { ...NO_PROGRESS, original: progress.original };
    } else if (earlier?.original) {
      await services.files.deleteOne(earlier.original).catch(() => undefined);
    }

    if (!started) {
      const stream = await openAsset(services.assets, source.id);
      let upload: { id: string };
      try {
        upload = await client.upload({
          fileName: source.filename_download || `${source.id}${from ? `.${from}` : ''}`,
          size,
          stream,
        });
      } finally {
        stream.destroy();
      }
      await save({ version, uploadId: upload.id, conversionId: null });
      started = await startUpload(upload.id);
    }
    if (progress.conversionId !== started.id) await save({ conversionId: started.id });
  } else if (request.url) {
    if (request.result.mode === 'replace')
      throw new ConverterStudioError(
        'invalidOptions',
        'Only a Directus file can be replaced, not a link.',
      );
    started = await client.start({
      url: request.url,
      to: request.to,
      ...(request.options ? { options: request.options } : {}),
      maxCredits: request.maxCredits,
    });
  } else {
    throw new ConverterStudioError('invalidOptions', 'Give a Directus file id or a URL.');
  }

  let done: ConversionView;
  try {
    done = await client.finish(started, Math.max(1000, deadline - Date.now()));
  } catch (error) {
    // An original kept by an earlier try is not left behind when nothing will replace the file
    // (a passing trouble is tried again, with this original).
    const failure = asConverterStudioError(error);
    if (progress.original && (failure.kind !== 'transient' || failure.code === 'timeout')) {
      await services.files.deleteOne(progress.original).catch(() => undefined);
      await save({ original: null });
    }
    throw error;
  }
  const name = outputName(
    source?.filename_download ?? done.inputName ?? done.outputName ?? 'file',
    request.to,
  );
  const type = mimeOf(request.to);
  const conversion = { id: done.id, from: done.from, to: done.to, credits: done.credits };

  // Replace mode: keep the original first, as a file of its own (no events: it must not be
  // converted again by this extension's upload hook).
  let original: string | null = null;
  // An original kept by an earlier try (stopped by a restart) is used, not kept twice.
  if (progress.original) {
    const kept = await services.files
      .readOne(progress.original, { fields: ['id'] })
      .catch(() => null);
    if (kept && request.result.mode === 'replace' && request.result.originalsFolder !== false)
      original = progress.original;
    else if (kept) await services.files.deleteOne(progress.original).catch(() => undefined);
  }
  if (
    !original &&
    source &&
    request.result.mode === 'replace' &&
    request.result.originalsFolder !== false
  ) {
    const stream = await openAsset(services.assets, source.id);
    try {
      original = String(
        await services.files.uploadOne(
          stream,
          {
            filename_download: source.filename_download,
            title: source.title,
            type: source.type,
            storage: source.storage,
            folder: request.result.originalsFolder,
            description: `Original of ${source.filename_download ?? source.id} (file ${source.id}), kept by Converter Studio before it was converted to ${request.to.toUpperCase()}.`,
          },
          undefined,
          { emitEvents: false },
        ),
      );
    } catch (cause) {
      throw new ConverterStudioError(
        'storageFailed',
        `The original could not be kept, so nothing was replaced (${reason(cause)}).`,
        { cause },
      );
    }
    await save({ original });
  }

  const discardOriginal = async () => {
    if (!original) return;
    await services.files.deleteOne(original).catch(() => undefined);
    await save({ original: null });
  };

  try {
    if (source && request.result.mode === 'replace') {
      // The file may have been replaced or deleted meanwhile: then it is left alone.
      const now = await readFile(services.files, source.id).catch(() => null);
      if (
        !now ||
        now.uploaded_on !== source.uploaded_on ||
        String(now.filesize) !== String(source.filesize)
      )
        throw new ConverterStudioError('fileChanged');
    }
    const response = await client.download(done.downloadUrl!);
    const stream = Readable.fromWeb(response.body as unknown as WebReadableStream);
    let id: string;
    try {
      if (source && request.result.mode === 'replace') {
        id = String(
          await services.files.uploadOne(stream, { filename_download: name, type }, source.id, {
            emitEvents: request.emitEvents,
          }),
        );
      } else {
        const folder =
          request.result.mode === 'new' && request.result.folder !== undefined
            ? request.result.folder
            : (source?.folder ?? null);
        id = String(
          await services.files.uploadOne(
            stream,
            {
              filename_download: name,
              title: source?.title ?? titleOf(name),
              type,
              ...(source ? { storage: source.storage } : {}),
              folder,
            },
            undefined,
            { emitEvents: request.emitEvents },
          ),
        );
      }
    } catch (cause) {
      if (cause instanceof ConverterStudioError) throw cause;
      throw new ConverterStudioError(
        'storageFailed',
        `${ERROR_TEXT.storageFailed} (${reason(cause)})`,
        {
          cause,
        },
      );
    } finally {
      stream.destroy();
    }
    return {
      file: id,
      original,
      replaced: Boolean(source && request.result.mode === 'replace'),
      name,
      type,
      size: done.outputSize,
      conversion,
    };
  } catch (error) {
    await discardOriginal();
    throw error;
  }
}
