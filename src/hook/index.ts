import type { HookConfig } from '@directus/types';
import { ConverterStudioClient } from '../lib/client';
import { DatabaseUploadQueue, MemoryUploadQueue, prepareQueueTable } from '../lib/queue';
import { directusServices } from '../lib/services';
import { readSettings } from '../lib/settings';
import { UploadConverter } from '../lib/uploads';

/**
 * Converts uploads that Directus and browsers cannot use (HEIC and RAW photos, videos, and when
 * turned on office documents and audio) through Converter Studio, as soon as they are uploaded.
 * Configured with environment variables (README); does nothing without an API key.
 *
 * (A plain function rather than `defineHook`, which would bundle the SDK's schemas into the API.)
 */
const hook: HookConfig = ({ action, schedule }, { services, getSchema, logger, env, database }) => {
  const settings = readSettings(env);
  if (settings.uploads === 'off') return;
  if (!settings.apiKey) {
    logger.info(
      'Converter Studio: uploads are not converted, because CONVERTER_STUDIO_API_KEY is not set.',
    );
    return;
  }
  if (settings.rules.length === 0) return;

  const converter = new UploadConverter({
    settings,
    client: new ConverterStudioClient({ apiKey: settings.apiKey, apiUrl: settings.apiUrl }),
    services: async () => directusServices(services, await getSchema()),
    logger,
    // Uploads waiting to be converted are kept in a table of Directus's database, made the first
    // time it is needed; if it cannot be made, they are kept in memory as before (a restart then
    // loses them).
    queue: () =>
      prepareQueueTable(database).then(
        () => new DatabaseUploadQueue(database),
        (cause: unknown) => {
          logger.warn(
            `Converter Studio: the queue table could not be made (${cause instanceof Error ? cause.message : String(cause)}); uploads waiting to be converted are lost if Directus restarts.`,
          );
          return new MemoryUploadQueue();
        },
      ),
  });
  logger.info(
    `Converter Studio: converting uploads (${settings.rules.join(', ')}; ${settings.uploads}, at most ${settings.maxCredits} credits a file).`,
  );

  // The server is up (never in CLI commands): pick up what a restart left waiting, then look
  // every minute for retries and for uploads of instances that stopped.
  action('server.start', () => void converter.start());
  schedule('* * * * *', async () => {
    await converter.sweep();
  });

  action('files.upload', (meta, context) => {
    const payload = (meta['payload'] ?? {}) as Record<string, unknown>;
    const key = meta['key'];
    if (typeof key !== 'string' && typeof key !== 'number') return;
    converter.onUpload({
      key: String(key),
      fileName:
        typeof payload['filename_download'] === 'string' ? payload['filename_download'] : null,
      type: typeof payload['type'] === 'string' ? payload['type'] : null,
      user: context.accountability?.user ?? null,
    });
  });

  action('files.delete', (meta) => {
    const keys = Array.isArray(meta['keys']) ? meta['keys'] : [];
    if (keys.length > 0) void converter.onDelete(keys.map(String));
  });
};

export default hook;
