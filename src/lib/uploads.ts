import { randomUUID } from 'node:crypto';
import { credits, type ConverterStudioClient } from './client';
import { convertFile, type ConvertOutcome, type DirectusServices } from './convert-file';
import { asConverterStudioError, type ConverterStudioError } from './errors';
import { RULES, formatOf, type RuleName } from './formats';
import { originalsFolder, type FoldersServiceLike } from './folders';
import { MemoryUploadQueue, type PendingUpload, type UploadQueueStore } from './queue';
import { ruleFor, type Settings } from './settings';

/**
 * Converting uploads: a `files.upload` action becomes a row in a queue that survives restarts
 * (queue.ts), converted by this process a few at a time. Only new uploads (and files replaced by
 * an upload) are converted, never the files already in the library, so installing the extension
 * spends no credits by itself.
 */

export interface NotificationsServiceLike {
  createOne(data: Record<string, unknown>): Promise<unknown>;
}

/** Services built for one job (with a fresh schema, full access). */
export interface JobServices extends DirectusServices {
  folders: FoldersServiceLike;
  notifications: NotificationsServiceLike;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface UploadEvent {
  key: string;
  fileName: string | null;
  type: string | null;
  /** The user who uploaded it, to tell them when it could not be converted. */
  user: string | null;
}

export interface UploadConverterDeps {
  settings: Settings;
  client: ConverterStudioClient;
  services: () => Promise<JobServices>;
  logger: Logger;
  /**
   * Where uploads waiting to be converted are kept: in Directus, a table in its database
   * (`DatabaseUploadQueue`), so a restart loses none of them. In memory when not given.
   */
  queue?: UploadQueueStore | (() => Promise<UploadQueueStore>);
  /** This process's name when it holds an upload (several Directus instances share the queue). */
  instance?: string;
  now?: () => number;
  /** Waits before a job is tried again; replaced in tests. */
  delay?: (ms: number, job: () => void) => void;
}

/** How long automatic conversions pause after the key stopped working. */
const AUTH_PAUSE_MS = 60 * 60_000;
/** How long they pause when the account is out of credits and the API says nothing of renewal. */
const CREDITS_PAUSE_MS = 60 * 60_000;
/** The longest pause for credits (a monthly allowance). */
const MAX_CREDITS_PAUSE_MS = 31 * 24 * 60 * 60_000;
/** Busy or unreachable: tried again this long after, at most this many times. */
const RETRY_DELAY_MS = 2 * 60_000;
const MAX_RETRIES = 2;
/**
 * An upload being converted is held this long, and the hold is renewed every RENEW_MS while the
 * work goes on. When the process stops, another one (or the same one, restarted) takes the upload
 * over once the hold ran out. Shorter than RETRY_DELAY_MS, so a retry always finds it free.
 */
export const HOLD_MS = 90_000;
const RENEW_MS = 30_000;

/** A thrown value's message, for the log. */
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export class UploadConverter {
  private readonly settings: Settings;
  private readonly client: ConverterStudioClient;
  private readonly services: () => Promise<JobServices>;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly delay: (ms: number, job: () => void) => void;
  private readonly openQueue: () => Promise<UploadQueueStore>;
  private opened: Promise<UploadQueueStore> | null = null;
  /** Uploads that could not be written to the queue: converted all the same, from memory. */
  private readonly unsaved = new MemoryUploadQueue();
  private readonly instance: string;

  /** Files queued or being converted here: an event for one of them is not another job. */
  private readonly busy = new Set<string>();
  private readonly waiting: string[] = [];
  private readonly converting = new Set<string>();
  private renewal: ReturnType<typeof setInterval> | null = null;
  private pausedUntil = 0;
  private pauseReason: ConverterStudioError | null = null;
  /** Users told about the current pause (once each). */
  private readonly toldOfPause = new Set<string>();
  private originalsFolder: Promise<string> | null = null;
  /** Settles when the queue is empty (for tests and shutdown). */
  private idleWaiters: Array<() => void> = [];

  constructor(deps: UploadConverterDeps) {
    this.settings = deps.settings;
    this.client = deps.client;
    this.services = deps.services;
    this.logger = deps.logger;
    this.now = deps.now ?? Date.now;
    this.delay = deps.delay ?? ((ms, job) => void setTimeout(job, ms).unref?.());
    const queue = deps.queue ?? new MemoryUploadQueue();
    this.openQueue = typeof queue === 'function' ? queue : async () => queue;
    this.instance = deps.instance ?? randomUUID();
  }

  /** The queue, opened (the table made) the first time it is needed. */
  private queue(): Promise<UploadQueueStore> {
    return (this.opened ??= this.openQueue());
  }

  /** A `files.upload` action. Returns whether a conversion was queued. */
  onUpload(event: UploadEvent): boolean {
    if (this.busy.has(event.key)) return false;
    const rule = ruleFor(this.settings, formatOf(event.fileName, event.type));
    if (!rule) return false;
    if (this.now() < this.pausedUntil) {
      this.tellOfPause(event, event.fileName ?? event.key);
      return false;
    }
    this.busy.add(event.key);
    void this.admit(event, rule);
    return true;
  }

  /** A `files.delete` action: deleted files waiting to be converted are forgotten. */
  async onDelete(keys: readonly string[]): Promise<void> {
    const queue = await this.queue();
    for (const key of keys) {
      await this.unsaved.remove(key);
      await queue
        .remove(key)
        .catch((cause) =>
          this.logger.warn(
            `Converter Studio: the deleted file ${key} could not be removed from the queue (${message(cause)}).`,
          ),
        );
    }
  }

  /**
   * Picks up the uploads a restart left waiting (or another instance that stopped): now, and once
   * more when the holds of the stopped process have run out. The hook calls `sweep()` every
   * minute for the rest (retries, and instances that stop later).
   */
  async start(): Promise<void> {
    const found = await this.sweep();
    if (found > 0)
      this.logger.info(
        `Converter Studio: ${found} upload${found === 1 ? ' was' : 's were'} waiting to be converted from before Directus started; converting ${found === 1 ? 'it' : 'them'} now.`,
      );
    this.delay(HOLD_MS + 5000, () => void this.sweep());
  }

  /** Queues waiting uploads nobody works on (retries now due, or left by a stopped process). */
  async sweep(): Promise<number> {
    const room = this.settings.concurrency * 2 - this.waiting.length;
    if (room <= 0) return 0;
    let rows: PendingUpload[];
    try {
      rows = await (await this.queue()).due(this.now(), room + this.busy.size);
    } catch (cause) {
      this.logger.warn(
        `Converter Studio: the uploads waiting to be converted could not be read (${message(cause)}).`,
      );
      return 0;
    }
    let taken = 0;
    for (const row of rows) {
      if (taken >= room) break;
      if (this.busy.has(row.file)) continue;
      this.busy.add(row.file);
      this.enqueue(row.file);
      taken++;
    }
    return taken;
  }

  /** Resolves when no conversion is queued or running. */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private isIdle() {
    return this.converting.size === 0 && this.waiting.length === 0 && this.busy.size === 0;
  }

  /** Keeps a new upload in the queue, then converts it when its turn comes. */
  private async admit(event: UploadEvent, rule: RuleName) {
    const upload = {
      file: event.key,
      rule,
      fileName: event.fileName,
      user: event.user,
      queuedAt: this.now(),
    };
    try {
      // Not added when the file is waiting already (a restart left it, or another instance has
      // it): it goes on from where it is.
      await (await this.queue()).add(upload);
    } catch (cause) {
      this.logger.warn(
        `Converter Studio: ${event.fileName ?? event.key} (${event.key}) could not be kept in the queue table (${message(cause)}); it is converted all the same, but a restart before then loses it.`,
      );
      await this.unsaved.add(upload);
    }
    this.enqueue(event.key);
  }

  private enqueue(file: string) {
    this.waiting.push(file);
    this.pump();
  }

  private pump() {
    while (this.converting.size < this.settings.concurrency && this.waiting.length > 0) {
      const file = this.waiting.shift()!;
      this.converting.add(file);
      this.renew();
      void this.run(file).finally(() => {
        this.converting.delete(file);
        this.renew();
        this.pump();
        if (this.isIdle()) {
          const waiters = this.idleWaiters;
          this.idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    }
  }

  /** Renews the holds on the uploads being converted here, while there are any. */
  private renew() {
    if (this.converting.size > 0 && !this.renewal) {
      this.renewal = setInterval(() => {
        const files = [...this.converting];
        const until = this.now() + HOLD_MS;
        void this.queue()
          .then((queue) =>
            Promise.all([queue, this.unsaved].map((q) => q.extend(files, this.instance, until))),
          )
          .catch((cause) =>
            this.logger.warn(
              `Converter Studio: the queue could not be updated (${message(cause)}).`,
            ),
          );
      }, RENEW_MS);
      this.renewal.unref?.();
    } else if (this.converting.size === 0 && this.renewal) {
      clearInterval(this.renewal);
      this.renewal = null;
    }
  }

  private async run(file: string): Promise<void> {
    const queue = this.unsaved.rows.has(file) ? this.unsaved : await this.queue();
    let upload: PendingUpload | null = null;
    try {
      upload = await queue.claim(file, this.instance, this.now() + HOLD_MS, this.now());
    } catch (cause) {
      this.logger.warn(
        `Converter Studio: the upload ${file} could not be taken from the queue (${message(cause)}); it is tried again later.`,
      );
    }
    // Converted or deleted meanwhile, or held by another instance.
    if (!upload) {
      this.busy.delete(file);
      return;
    }

    const event: UploadEvent = {
      key: file,
      fileName: upload.fileName,
      type: null,
      user: upload.user,
    };
    const name = upload.fileName ?? file;
    const rule = upload.rule;
    let retrying = false;
    try {
      if (this.now() < this.pausedUntil) {
        this.tellOfPause(event, name);
        return;
      }
      if (upload.conversionId)
        this.logger.info(
          `Converter Studio: going on with the conversion of ${name} (${file}) started before (${upload.conversionId}).`,
        );
      const services = await this.services();
      const outcome: ConvertOutcome = await convertFile(services, this.client, {
        fileId: file,
        to: RULES[rule].target,
        options: this.settings.ruleOptions[rule],
        maxCredits: this.settings.maxCredits,
        timeoutMs: this.settings.timeoutMs,
        emitEvents: true,
        result:
          this.settings.uploads === 'copy'
            ? { mode: 'new', ...(this.settings.folder ? { folder: this.settings.folder } : {}) }
            : {
                mode: 'replace',
                originalsFolder: this.settings.keepOriginals
                  ? await this.originals(services.folders)
                  : false,
              },
        resume: upload,
        onProgress: (progress) =>
          queue
            .progress(file, progress)
            .catch((cause) =>
              this.logger.warn(
                `Converter Studio: how far the conversion of ${name} (${file}) got could not be saved (${message(cause)}).`,
              ),
            ),
      });
      this.logger.info(
        `Converter Studio: ${name} (${file}) was converted to ${outcome.name} (${credits(outcome.conversion.credits ?? 0)})${
          outcome.replaced
            ? outcome.original
              ? `; the original was kept as file ${outcome.original}`
              : ''
            : `; saved as file ${outcome.file}`
        }.`,
      );
    } catch (thrown) {
      const error = asConverterStudioError(thrown);
      // Replaced already, by a try that a restart stopped just before the file left the queue.
      if (error.code === 'alreadyTarget') return;
      if (error.kind === 'credits' || error.kind === 'auth') await this.pause(error);
      // Busy or unreachable: try again a little later (a conversion that started is picked up
      // where it is, never paid for twice). Never after a timeout: the conversion is given up.
      if (
        error.kind === 'transient' &&
        error.code !== 'timeout' &&
        error.code !== 'paused' &&
        upload.attempts < MAX_RETRIES
      ) {
        retrying = true;
        this.logger.warn(
          `Converter Studio: ${name} (${file}) could not be converted yet (${error.code}); trying again in ${RETRY_DELAY_MS / 60_000} minutes.`,
        );
        await queue
          .release(file, this.instance, {
            attempts: upload.attempts + 1,
            runAfter: this.now() + RETRY_DELAY_MS,
          })
          .catch((cause) =>
            this.logger.warn(
              `Converter Studio: the queue could not be updated (${message(cause)}).`,
            ),
          );
        this.delay(RETRY_DELAY_MS, () => this.enqueue(file));
        return;
      }
      this.logger.warn(
        `Converter Studio: ${name} (${file}) was not converted [${error.code}]: ${error.message}`,
      );
      if (error.code !== 'fileChanged') await this.notify(event, name, error);
    } finally {
      if (!retrying) {
        await queue
          .remove(file)
          .catch((cause) =>
            this.logger.warn(
              `Converter Studio: ${name} (${file}) could not be removed from the queue (${message(cause)}).`,
            ),
          );
        this.busy.delete(file);
      }
    }
  }

  /** An upload while conversions are paused: logged, and its uploader told once. */
  private tellOfPause(event: UploadEvent, name: string) {
    const until = new Date(this.pausedUntil).toISOString();
    this.logger.warn(
      `Converter Studio: ${name} (${event.key}) was not converted: conversions are paused until ${until} (${this.pauseReason?.code ?? 'paused'}).`,
    );
    if (event.user && !this.toldOfPause.has(event.user)) {
      this.toldOfPause.add(event.user);
      void this.notify(event, name, this.pauseReason, `Conversions are paused until ${until}.`);
    }
  }

  /** Out of credits: until they renew (as the account says). A key that does not work: an hour. */
  private async pause(error: ConverterStudioError) {
    let until = this.now() + (error.kind === 'auth' ? AUTH_PAUSE_MS : CREDITS_PAUSE_MS);
    if (error.kind === 'credits') {
      try {
        const account = await this.client.account();
        const renews = account.renewsAt ? Date.parse(account.renewsAt) : NaN;
        if (Number.isFinite(renews) && renews > this.now())
          until = Math.min(renews, this.now() + MAX_CREDITS_PAUSE_MS);
      } catch {
        // The account could not be read: the default pause.
      }
    }
    if (until > this.pausedUntil) {
      this.pausedUntil = until;
      this.pauseReason = error;
      this.toldOfPause.clear();
      this.logger.warn(
        `Converter Studio: automatic conversions are paused until ${new Date(until).toISOString()} [${error.code}]: ${error.message}`,
      );
    }
  }

  /** The folder for kept originals, found or made once. */
  private originals(folders: FoldersServiceLike): Promise<string> {
    // One lookup at a time, each after the one before, so two jobs never make two folders. The
    // folder may have been deleted since it was found: then it is found (or made) again.
    const previous = this.originalsFolder?.catch(() => null) ?? Promise.resolve(null);
    this.originalsFolder = previous.then(async (cached) => {
      if (cached && (await folders.readOne(cached, { fields: ['id'] }).catch(() => null)))
        return cached;
      return originalsFolder(folders, this.settings, (message) => this.logger.warn(message));
    });
    return this.originalsFolder;
  }

  /** Tells the uploader in Directus's notifications (which may also e-mail them). */
  private async notify(
    event: UploadEvent,
    name: string,
    error: ConverterStudioError | null,
    extra = '',
  ): Promise<void> {
    if (!this.settings.notify || !event.user) return;
    try {
      const services = await this.services();
      await services.notifications.createOne({
        recipient: event.user,
        subject: `Converter Studio could not convert ${name}`,
        message: [
          error?.message ?? 'Conversions are paused for a while.',
          extra,
          'The file was kept as it was uploaded.',
        ]
          .filter(Boolean)
          .join(' '),
        collection: 'directus_files',
        item: event.key,
      });
    } catch (cause) {
      this.logger.warn(
        `Converter Studio: the notification about ${name} could not be sent (${cause instanceof Error ? cause.message : String(cause)}).`,
      );
    }
  }
}
