import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { ConversionView, ConverterStudioClient } from './client';
import { ConverterStudioError, ERROR_TEXT } from './errors';
import { formatOf, mimeOf, outputName } from './formats';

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
  let started: ConversionView;
  const deadline = Date.now() + request.timeoutMs;

  if (request.fileId) {
    source = await readFile(services.files, request.fileId);
    const from = formatOf(source.filename_download, source.type);
    if (from === request.to) throw new ConverterStudioError('alreadyTarget');
    const size = Number(source.filesize);
    if (!(size > 0)) throw new ConverterStudioError('sourceEmpty');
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
    started = await client.start({
      uploadId: upload.id,
      to: request.to,
      ...(request.options ? { options: request.options } : {}),
      maxCredits: request.maxCredits,
    });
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

  const done = await client.finish(started, Math.max(1000, deadline - Date.now()));
  const name = outputName(
    source?.filename_download ?? done.inputName ?? done.outputName ?? 'file',
    request.to,
  );
  const type = mimeOf(request.to);
  const conversion = { id: done.id, from: done.from, to: done.to, credits: done.credits };

  // Replace mode: keep the original first, as a file of its own (no events: it must not be
  // converted again by this extension's upload hook).
  let original: string | null = null;
  if (source && request.result.mode === 'replace' && request.result.originalsFolder !== false) {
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
  }

  const discardOriginal = async () => {
    if (original) await services.files.deleteOne(original).catch(() => undefined);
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
