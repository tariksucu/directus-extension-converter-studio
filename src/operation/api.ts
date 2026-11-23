import type { OperationApiConfig } from '@directus/types';
import { credits } from '../lib/client';
import { runOperation, type OperationOptions } from '../lib/operation';
import { directusServices } from '../lib/services';
import { readSettings } from '../lib/settings';

/**
 * "Convert with Converter Studio": converts a Directus file (or a public link) to another format
 * and saves the result in the File Library. The result (`$last`) has the new file's id; on the
 * reject path, `$last.code` says why it failed.
 */
const operation: OperationApiConfig<OperationOptions> = {
  id: 'converter-studio-convert',
  handler: async (options, { services, getSchema, env, logger, accountability, database }) => {
    const settings = readSettings(env);
    try {
      const result = await runOperation(options, settings, async (permissions) =>
        directusServices(
          services,
          await getSchema({ database }),
          permissions === '$trigger' ? accountability : null,
        ),
      );
      logger.info(
        `Converter Studio: ${result.source} was converted to ${result.name} (${credits(result.conversion.credits ?? 0)}), file ${result.file}.`,
      );
      return result;
    } catch (failure) {
      const { code, message } = failure as { code?: string; message?: string };
      logger.warn(
        `Converter Studio: the Flow conversion failed [${code ?? 'unknown'}]: ${message ?? ''}`,
      );
      throw failure;
    }
  },
};

export default operation;
