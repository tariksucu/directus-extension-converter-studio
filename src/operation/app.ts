import { defineOperationApp } from '@directus/extensions-sdk';

/** Targets offered in the list; any other Converter Studio format id can be typed. */
const TARGETS: Array<[string, string]> = [
  ['jpg', 'JPG image'],
  ['png', 'PNG image'],
  ['webp', 'WebP image'],
  ['avif', 'AVIF image'],
  ['gif', 'GIF image'],
  ['tiff', 'TIFF image'],
  ['pdf', 'PDF document'],
  ['docx', 'Word document (DOCX)'],
  ['odt', 'OpenDocument text (ODT)'],
  ['txt', 'Plain text (TXT)'],
  ['html', 'HTML'],
  ['md', 'Markdown'],
  ['epub', 'EPUB e-book'],
  ['xlsx', 'Excel spreadsheet (XLSX)'],
  ['csv', 'CSV'],
  ['json', 'JSON'],
  ['pptx', 'PowerPoint (PPTX)'],
  ['mp4', 'MP4 video'],
  ['webm', 'WebM video'],
  ['mov', 'MOV video'],
  ['mp3', 'MP3 audio'],
  ['m4a', 'M4A audio'],
  ['wav', 'WAV audio'],
  ['ogg', 'Ogg audio'],
  ['flac', 'FLAC audio'],
  ['vtt', 'WebVTT subtitles'],
  ['srt', 'SRT subtitles'],
  ['woff2', 'WOFF2 web font'],
  ['zip', 'ZIP archive'],
];

export default defineOperationApp({
  id: 'converter-studio-convert',
  name: 'Convert with Converter Studio',
  icon: 'transform',
  description: 'Convert a file to another format and save it in the File Library.',
  overview: ({ file, url, to, result }) => [
    { label: 'File', text: String(file || url || '') },
    { label: 'Convert to', text: String(to ?? '').toUpperCase() },
    { label: 'Result', text: result === 'replace' ? 'Replaces the file' : 'New file' },
  ],
  options: [
    {
      field: 'file',
      name: 'File',
      type: 'string',
      meta: {
        width: 'full',
        interface: 'input',
        options: { placeholder: '{{ $trigger.key }}', font: 'monospace' },
        note: 'The id of the Directus file to convert, for example {{ $trigger.key }} in a Flow on "files.upload", or {{ $trigger.payload.image }} on an item.',
      },
    },
    {
      field: 'url',
      name: 'Or a URL',
      type: 'string',
      meta: {
        width: 'full',
        interface: 'input',
        options: { placeholder: 'https://example.com/photo.heic', font: 'monospace' },
        note: 'A public link Converter Studio downloads the file from (instead of a Directus file).',
      },
    },
    {
      field: 'to',
      name: 'Convert to',
      type: 'string',
      meta: {
        width: 'half',
        interface: 'select-dropdown',
        required: true,
        options: {
          allowOther: true,
          choices: TARGETS.map(([value, text]) => ({ value, text })),
        },
        note: 'Any of the 67 Converter Studio formats (GET /v1/formats); type its id for one not listed.',
      },
      schema: { default_value: 'jpg' },
    },
    {
      field: 'result',
      name: 'Result',
      type: 'string',
      meta: {
        width: 'half',
        interface: 'select-dropdown',
        options: {
          choices: [
            { value: 'new', text: 'Save as a new file' },
            { value: 'replace', text: 'Replace the file (same id)' },
          ],
        },
      },
      schema: { default_value: 'new' },
    },
    {
      field: 'folder',
      name: 'Folder',
      type: 'uuid',
      meta: {
        width: 'half',
        interface: 'system-folder',
        note: 'Where the new file goes.',
        conditions: [{ rule: { result: { _eq: 'replace' } }, hidden: true }],
      },
    },
    {
      field: 'keepOriginal',
      name: 'Keep the original',
      type: 'boolean',
      meta: {
        width: 'half',
        interface: 'boolean',
        options: { label: 'Save the original as a file of its own first' },
        hidden: true,
        conditions: [{ rule: { result: { _eq: 'replace' } }, hidden: false }],
      },
      schema: { default_value: true },
    },
    {
      field: 'maxCredits',
      name: 'Credit limit',
      type: 'integer',
      meta: {
        width: 'half',
        interface: 'input',
        options: { placeholder: '20', min: 0 },
        note: 'A conversion that costs more is not started and costs nothing (empty: CONVERTER_STUDIO_MAX_CREDITS, else 20).',
      },
    },
    {
      field: 'timeout',
      name: 'Timeout (seconds)',
      type: 'integer',
      meta: {
        width: 'half',
        interface: 'input',
        options: { placeholder: '600', min: 10 },
      },
    },
    {
      field: 'options',
      name: 'Conversion options',
      type: 'json',
      meta: {
        width: 'full',
        interface: 'input-code',
        options: { language: 'json', placeholder: '{ "quality": "high", "longSide": "1920" }' },
        note: 'Optional settings from the Converter Studio API (converter.studio/developers), such as quality, longSide, height or bitrate.',
      },
    },
    {
      field: 'permissions',
      name: 'Permissions',
      type: 'string',
      meta: {
        width: 'full',
        interface: 'select-dropdown',
        options: {
          choices: [
            { value: '$full', text: 'Full access' },
            { value: '$trigger', text: 'From the trigger (the user who started the Flow)' },
          ],
        },
        note: 'Whose access reads the file and saves the result.',
      },
      schema: { default_value: '$full' },
    },
  ],
});
