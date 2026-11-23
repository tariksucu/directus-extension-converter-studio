import { ORIGINALS_FOLDER_NAME, type Settings } from './settings';

export interface FoldersServiceLike {
  readOne(id: string, query?: { fields?: string[] }): Promise<Record<string, unknown>>;
  readByQuery(query: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  createOne(data: Record<string, unknown>): Promise<string | number>;
}

/**
 * The folder for kept originals: `CONVERTER_STUDIO_ORIGINALS_FOLDER` when it exists, else a
 * "Converter Studio originals" folder at the root of the File Library (made the first time).
 */
export async function originalsFolder(
  folders: FoldersServiceLike,
  settings: Settings,
  warn?: (message: string) => void,
): Promise<string> {
  const configured = settings.originalsFolder;
  if (configured) {
    const found = await folders.readOne(configured, { fields: ['id'] }).catch(() => null);
    if (found) return configured;
    warn?.(
      `Converter Studio: the folder CONVERTER_STUDIO_ORIGINALS_FOLDER (${configured}) does not exist; originals go to "${ORIGINALS_FOLDER_NAME}".`,
    );
  }
  const existing = await folders.readByQuery({
    filter: { _and: [{ name: { _eq: ORIGINALS_FOLDER_NAME } }, { parent: { _null: true } }] },
    fields: ['id'],
    limit: 1,
  });
  if (existing[0]?.['id']) return String(existing[0]['id']);
  return String(await folders.createOne({ name: ORIGINALS_FOLDER_NAME, parent: null }));
}
