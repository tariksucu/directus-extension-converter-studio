import { readFileSync } from 'node:fs';
import { DEFAULT_API_URL } from './client';
import { DEFAULT_RULES, RULES, RULE_NAMES, isRuleName, type RuleName } from './formats';

/**
 * The extension's settings, from Directus's environment (`.env`, Docker or the process). Directus
 * casts values itself (`20` becomes a number, `a,b` a list, `true` a boolean), so every reader
 * takes either form.
 */

/** What happens to an upload that a rule converts. */
export type UploadMode =
  /** The file keeps its id (every item and link that uses it follows) and gets the converted contents. */
  | 'replace'
  /** The converted file is saved as a new file; the upload stays as it is. */
  | 'copy'
  /** Uploads are not converted (the Flow operation still works). */
  | 'off';

export interface Settings {
  /** The API key, or `null` when none is set. Never logged. */
  apiKey: string | null;
  apiUrl: string;
  uploads: UploadMode;
  rules: readonly RuleName[];
  /** Converter Studio options per rule, over the rule's own (`CONVERTER_STUDIO_RULE_OPTIONS`). */
  ruleOptions: Readonly<Record<RuleName, Record<string, unknown>>>;
  /** A conversion that costs more is not started (nothing is charged). */
  maxCredits: number;
  /** `replace`: keep the uploaded original as a file of its own. */
  keepOriginals: boolean;
  /** Folder (id) for the kept originals; `null`: a "Converter Studio originals" folder. */
  originalsFolder: string | null;
  /** `copy`: folder (id) for the converted files; `null`: the upload's own folder. */
  folder: string | null;
  /** The longest one conversion may take, upload and download included. */
  timeoutMs: number;
  /** Conversions of uploads at the same time. */
  concurrency: number;
  /** Tell the uploader in Directus (a notification) when an upload could not be converted. */
  notify: boolean;
}

const PREFIX = 'CONVERTER_STUDIO_';
export const ORIGINALS_FOLDER_NAME = 'Converter Studio originals';
export const DEFAULT_MAX_CREDITS = 20;

type Env = Record<string, unknown>;

const raw = (env: Env, name: string): unknown => env[PREFIX + name];

function text(env: Env, name: string): string | null {
  const value = raw(env, name);
  if (value === undefined || value === null) return null;
  const result = (Array.isArray(value) ? value.join(',') : String(value)).trim();
  return result === '' ? null : result;
}

function list(env: Env, name: string): string[] | null {
  const value = raw(env, name);
  if (value === undefined || value === null || value === '') return null;
  const items = Array.isArray(value) ? value.map(String) : String(value).split(',');
  return items.map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const value = raw(env, name);
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  const word = String(value ?? '')
    .trim()
    .toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(word)) return true;
  if (['false', '0', 'no', 'off'].includes(word)) return false;
  return fallback;
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const value = Number(raw(env, name));
  if (raw(env, name) === undefined || raw(env, name) === '' || !Number.isFinite(value))
    return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function folderId(env: Env, name: string): string | null {
  const value = text(env, name);
  return value && UUID.test(value) ? value.toLowerCase() : null;
}

/** The API key: `CONVERTER_STUDIO_API_KEY`, or the file `CONVERTER_STUDIO_API_KEY_FILE` names (Docker secrets). */
function apiKey(env: Env, readFile: (path: string) => string): string | null {
  const direct = text(env, 'API_KEY');
  if (direct) return direct;
  const path = text(env, 'API_KEY_FILE');
  if (!path) return null;
  try {
    return readFile(path).trim() || null;
  } catch {
    return null;
  }
}

function ruleOptions(env: Env): Record<RuleName, Record<string, unknown>> {
  let custom: unknown = raw(env, 'RULE_OPTIONS');
  // Without a `json:` prefix, Directus reads a value with commas as a list: put it back together.
  if (Array.isArray(custom)) custom = custom.map(String).join(',');
  if (typeof custom === 'string') {
    try {
      custom = JSON.parse(custom);
    } catch {
      custom = null;
    }
  }
  const options = {} as Record<RuleName, Record<string, unknown>>;
  for (const name of RULE_NAMES) {
    const extra = (custom as Record<string, unknown> | null)?.[name];
    options[name] = {
      ...RULES[name].options,
      ...(extra && typeof extra === 'object' && !Array.isArray(extra)
        ? (extra as Record<string, unknown>)
        : {}),
    };
  }
  return options;
}

export function readSettings(
  env: Env,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): Settings {
  const mode = text(env, 'UPLOADS')?.toLowerCase();
  const rules = list(env, 'UPLOAD_RULES');
  return {
    apiKey: apiKey(env, readFile),
    apiUrl: (text(env, 'API_URL') ?? DEFAULT_API_URL).replace(/\/+$/, ''),
    uploads: mode === 'copy' || mode === 'off' ? mode : 'replace',
    rules: rules === null ? DEFAULT_RULES : RULE_NAMES.filter((name) => rules.includes(name)),
    ruleOptions: ruleOptions(env),
    maxCredits: integer(env, 'MAX_CREDITS', DEFAULT_MAX_CREDITS, 0, 100_000),
    keepOriginals: bool(env, 'KEEP_ORIGINALS', true),
    originalsFolder: folderId(env, 'ORIGINALS_FOLDER'),
    folder: folderId(env, 'FOLDER'),
    timeoutMs: integer(env, 'TIMEOUT', 1800, 30, 6 * 3600) * 1000,
    concurrency: integer(env, 'CONCURRENCY', 2, 1, 8),
    notify: bool(env, 'NOTIFY', true),
  };
}

/** The rule that converts a format on upload, among the rules that are on. */
export function ruleFor(settings: Settings, format: string | null): RuleName | null {
  if (!format) return null;
  for (const name of settings.rules)
    if ((RULES[name].sources as readonly string[]).includes(format)) return name;
  return null;
}

export { isRuleName };
