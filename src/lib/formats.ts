/**
 * Converter Studio's formats (the API's catalogue, `GET /v1/formats`, on 2026-11-22): the format
 * ids, the file extensions and MIME types that lead to them, and the upload rules.
 */

/** Every format id the API takes as a target (`to`), with the MIME type Directus stores. */
export const FORMAT_MIME: Readonly<Record<string, string>> = {
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  tar: 'application/x-tar',
  tgz: 'application/gzip',
  zip: 'application/zip',
  aac: 'audio/aac',
  aiff: 'audio/aiff',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  wma: 'audio/x-ms-wma',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  html: 'text/html',
  md: 'text/markdown',
  odt: 'application/vnd.oasis.opendocument.text',
  pdf: 'application/pdf',
  rtf: 'application/rtf',
  txt: 'text/plain',
  azw3: 'application/vnd.amazon.ebook',
  epub: 'application/epub+zip',
  fb2: 'application/x-fictionbook+xml',
  mobi: 'application/x-mobipocket-ebook',
  otf: 'font/otf',
  ttf: 'font/ttf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  arw: 'image/x-sony-arw',
  avif: 'image/avif',
  bmp: 'image/bmp',
  cr2: 'image/x-canon-cr2',
  dng: 'image/x-adobe-dng',
  gif: 'image/gif',
  heic: 'image/heic',
  ico: 'image/x-icon',
  jpg: 'image/jpeg',
  nef: 'image/x-nikon-nef',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
  odp: 'application/vnd.oasis.opendocument.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ass: 'text/x-ssa',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  ai: 'application/postscript',
  eps: 'application/postscript',
  svg: 'image/svg+xml',
  '3gp': 'video/3gpp',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  webm: 'video/webm',
  wmv: 'video/x-ms-wmv',
};

/** The file extension a converted file gets (the format id, except for a few). */
const OUTPUT_EXTENSION: Readonly<Record<string, string>> = { tgz: 'tar.gz' };

/** File extensions that are another name for a format id. */
const EXTENSION_ALIASES: Readonly<Record<string, string>> = {
  heif: 'heic',
  jpeg: 'jpg',
  jpe: 'jpg',
  jfif: 'jpg',
  aif: 'aiff',
  oga: 'ogg',
  yml: 'yaml',
  htm: 'html',
  markdown: 'md',
  text: 'txt',
  tif: 'tiff',
  ssa: 'ass',
  '3g2': '3gp',
  qt: 'mov',
  m4v: 'mp4',
};

/** MIME types (as browsers and Directus store them) that name a format. */
const MIME_FORMATS: Readonly<Record<string, string>> = {
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/heic-sequence': 'heic',
  'image/heif-sequence': 'heic',
  'image/jpeg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/tiff': 'tiff',
  'image/bmp': 'bmp',
  'image/x-canon-cr2': 'cr2',
  'image/x-nikon-nef': 'nef',
  'image/x-sony-arw': 'arw',
  'image/x-adobe-dng': 'dng',
  'image/dng': 'dng',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/avi': 'avi',
  'video/x-matroska': 'mkv',
  'video/x-ms-wmv': 'wmv',
  'video/x-flv': 'flv',
  'video/3gpp': '3gp',
  'video/3gpp2': '3gp',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aiff': 'aiff',
  'audio/x-aiff': 'aiff',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/x-ms-wma': 'wma',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
};

export const isFormat = (value: string): boolean => Object.hasOwn(FORMAT_MIME, value);

/** The format a file is in, from its name's extension, else from its MIME type; `null` if neither says. */
export function formatOf(
  fileName: string | null | undefined,
  mimeType?: string | null,
): string | null {
  const name = (fileName ?? '').toLowerCase();
  if (name.endsWith('.tar.gz')) return 'tgz';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    const extension = name.slice(dot + 1);
    const format = EXTENSION_ALIASES[extension] ?? extension;
    if (isFormat(format)) return format;
  }
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  return MIME_FORMATS[mime] ?? null;
}

/** The MIME type a converted file is stored with. */
export const mimeOf = (format: string): string => FORMAT_MIME[format] ?? 'application/octet-stream';

/** `IMG_0001.HEIC` → `IMG_0001.jpg` (a name without an extension just gets one). */
export function outputName(fileName: string | null | undefined, format: string): string {
  const name = (fileName ?? '').trim() || 'file';
  const lower = name.toLowerCase();
  let base = name;
  if (lower.endsWith('.tar.gz')) base = name.slice(0, -7);
  else {
    const dot = name.lastIndexOf('.');
    if (dot > 0) base = name.slice(0, dot);
  }
  return `${base}.${OUTPUT_EXTENSION[format] ?? format}`;
}

/**
 * The upload rules: what each kind of file becomes when it is uploaded. Only formats that
 * browsers or Directus's own image transformations cannot use are converted, and a rule's target
 * is never one of its sources (so a converted file is never converted again).
 */
export const RULES = {
  /** iPhone photos: Directus cannot make thumbnails of them and most browsers cannot show them. */
  heic: { target: 'jpg', sources: ['heic'], options: { quality: 'high' } },
  /** Camera RAW photos. */
  raw: { target: 'jpg', sources: ['cr2', 'nef', 'arw', 'dng'], options: { quality: 'high' } },
  /** Videos most browsers do not play. */
  video: {
    target: 'mp4',
    sources: ['mov', 'avi', 'mkv', 'wmv', 'flv', '3gp'],
    options: { height: '1080', quality: 'balanced' },
  },
  /** Office documents, which browsers cannot preview. */
  office: {
    target: 'pdf',
    sources: ['doc', 'docx', 'odt', 'rtf', 'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods'],
    options: {},
  },
  /** Audio formats browsers do not all play. */
  audio: { target: 'mp3', sources: ['wav', 'aiff', 'flac', 'wma'], options: { bitrate: '192' } },
} as const satisfies Record<
  string,
  { target: string; sources: readonly string[]; options: Record<string, unknown> }
>;

export type RuleName = keyof typeof RULES;
export const RULE_NAMES = Object.keys(RULES) as RuleName[];
/** The rules that are on when `CONVERTER_STUDIO_UPLOAD_RULES` is not set. */
export const DEFAULT_RULES: readonly RuleName[] = ['heic', 'raw', 'video'];

export const isRuleName = (value: string): value is RuleName => Object.hasOwn(RULES, value);
