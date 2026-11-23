import type { Accountability, SchemaOverview } from '@directus/types';
import type { AssetsServiceLike, FilesServiceLike } from './convert-file';
import type { FoldersServiceLike } from './folders';
import type { JobServices, NotificationsServiceLike } from './uploads';

type ServiceClass<T> = new (options: {
  schema: SchemaOverview;
  accountability?: Accountability | null;
  knex?: unknown;
}) => T;

/** The services this extension uses, from an extension's `context.services`. */
export interface ServiceClasses {
  FilesService: ServiceClass<FilesServiceLike>;
  AssetsService: ServiceClass<AssetsServiceLike>;
  FoldersService: ServiceClass<FoldersServiceLike>;
  NotificationsService: ServiceClass<NotificationsServiceLike>;
}

/**
 * Directus's services for one job. Without accountability they have full access, as an upload
 * hook needs (the uploader may not be allowed to replace files); the Flow operation passes the
 * trigger's accountability when asked to.
 */
export function directusServices(
  services: unknown,
  schema: SchemaOverview,
  accountability: Accountability | null = null,
): JobServices {
  const classes = services as ServiceClasses;
  const options = { schema, accountability };
  return {
    files: new classes.FilesService(options),
    assets: new classes.AssetsService(options),
    folders: new classes.FoldersService(options),
    notifications: new classes.NotificationsService({ schema }),
  };
}
