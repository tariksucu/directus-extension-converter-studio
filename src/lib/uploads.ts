import { credits, type ConverterStudioClient } from './client';
import { convertFile, type ConvertOutcome, type DirectusServices } from './convert-file';
import { asConverterStudioError, type ConverterStudioError } from './errors';
import { RULES, formatOf } from './formats';
import { originalsFolder, type FoldersServiceLike } from './folders';
import { ruleFor, type Settings } from './settings';

/**
 * Converting uploads: a `files.upload` action becomes a job in a small in-process queue. Only
 * new uploads (and files replaced by an upload) are converted, never the files already in the
 * library, so installing the extension spends no credits by itself.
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

export class UploadConverter {
  private readonly settings: Settings;
  private readonly client: ConverterStudioClient;
  private readonly services: () => Promise<JobServices>;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly delay: (ms: number, job: () => void) => void;

  /** Files queued or being converted: an event for one of them is not another job. */
  private readonly busy = new Set<string>();
  private readonly waiting: Array<() => Promise<void>> = [];
  private running = 0;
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
  }

  /** A `files.upload` action. Returns whether a conversion was queued. */
  onUpload(event: UploadEvent): boolean {
    if (this.busy.has(event.key)) return false;
    const rule = ruleFor(this.settings, formatOf(event.fileName, event.type));
    if (!rule) return false;
    const name = event.fileName ?? event.key;
    if (this.now() < this.pausedUntil) {
      const until = new Date(this.pausedUntil).toISOString();
      this.logger.warn(
        `Converter Studio: ${name} (${event.key}) was not converted: conversions are paused until ${until} (${this.pauseReason?.code ?? 'paused'}).`,
      );
      if (event.user && !this.toldOfPause.has(event.user)) {
        this.toldOfPause.add(event.user);
        void this.notify(event, name, this.pauseReason, `Conversions are paused until ${until}.`);
      }
      return false;
    }
    this.busy.add(event.key);
    this.enqueue(() => this.run(event, rule, 0));
    return true;
  }

  /** Resolves when no conversion is queued or running. */
  idle(): Promise<void> {
    if (this.running === 0 && this.waiting.length === 0 && this.busy.size === 0)
      return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private enqueue(job: () => Promise<void>) {
    this.waiting.push(job);
    this.pump();
  }

  private pump() {
    while (this.running < this.settings.concurrency && this.waiting.length > 0) {
      const job = this.waiting.shift()!;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.pump();
        if (this.running === 0 && this.waiting.length === 0 && this.busy.size === 0) {
          const waiters = this.idleWaiters;
          this.idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    }
  }

  private async run(event: UploadEvent, rule: keyof typeof RULES, attempt: number): Promise<void> {
    const name = event.fileName ?? event.key;
    let retrying = false;
    try {
      const services = await this.services();
      const outcome: ConvertOutcome = await convertFile(services, this.client, {
        fileId: event.key,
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
      });
      this.logger.info(
        `Converter Studio: ${name} (${event.key}) was converted to ${outcome.name} (${credits(outcome.conversion.credits ?? 0)})${
          outcome.replaced
            ? outcome.original
              ? `; the original was kept as file ${outcome.original}`
              : ''
            : `; saved as file ${outcome.file}`
        }.`,
      );
    } catch (thrown) {
      const error = asConverterStudioError(thrown);
      if (error.kind === 'credits' || error.kind === 'auth') await this.pause(error);
      // Busy or unreachable: try again a little later (never after a timeout, which could pay twice).
      if (
        error.kind === 'transient' &&
        error.code !== 'timeout' &&
        error.code !== 'paused' &&
        attempt < MAX_RETRIES
      ) {
        retrying = true;
        this.logger.warn(
          `Converter Studio: ${name} (${event.key}) could not be converted yet (${error.code}); trying again in ${RETRY_DELAY_MS / 60_000} minutes.`,
        );
        this.delay(RETRY_DELAY_MS, () => this.enqueue(() => this.run(event, rule, attempt + 1)));
        return;
      }
      this.logger.warn(
        `Converter Studio: ${name} (${event.key}) was not converted [${error.code}]: ${error.message}`,
      );
      if (error.code !== 'fileChanged') await this.notify(event, name, error);
    } finally {
      if (!retrying) this.busy.delete(event.key);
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
