import type { HookConfig } from '@directus/types';
import { ConverterStudioClient } from '../lib/client';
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
const hook: HookConfig = ({ action }, { services, getSchema, logger, env }) => {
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
  });
  logger.info(
    `Converter Studio: converting uploads (${settings.rules.join(', ')}; ${settings.uploads}, at most ${settings.maxCredits} credits a file).`,
  );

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
};

export default hook;
