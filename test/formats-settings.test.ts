import { describe, expect, it } from 'vitest';
import { RULES, formatOf, isFormat, mimeOf, outputName } from '../src/lib/formats';
import { readSettings, ruleFor } from '../src/lib/settings';

describe('formats', () => {
  it('reads the format from the extension, then from the MIME type', () => {
    expect(formatOf('IMG_0001.HEIC')).toBe('heic');
    expect(formatOf('photo.heif')).toBe('heic');
    expect(formatOf('clip.MOV', 'video/quicktime')).toBe('mov');
    expect(formatOf('backup.tar.gz')).toBe('tgz');
    expect(formatOf('no-extension', 'image/heic')).toBe('heic');
    expect(formatOf('weird.xyz', 'application/octet-stream')).toBeNull();
    expect(formatOf(null, null)).toBeNull();
  });

  it('names and types the converted file', () => {
    expect(outputName('IMG_0001.HEIC', 'jpg')).toBe('IMG_0001.jpg');
    expect(outputName('a.b.docx', 'pdf')).toBe('a.b.pdf');
    expect(outputName('archive.tar.gz', 'zip')).toBe('archive.zip');
    expect(outputName('', 'tgz')).toBe('file.tar.gz');
    expect(mimeOf('jpg')).toBe('image/jpeg');
    expect(mimeOf('mp4')).toBe('video/mp4');
    expect(mimeOf('unknown')).toBe('application/octet-stream');
  });

  it("never converts a rule's result again", () => {
    for (const rule of Object.values(RULES)) {
      expect(isFormat(rule.target)).toBe(true);
      expect(rule.sources as readonly string[]).not.toContain(rule.target);
      for (const other of Object.values(RULES))
        expect(other.sources as readonly string[]).not.toContain(rule.target);
    }
  });
});

describe('settings', () => {
  it('has safe defaults: nothing without a key, HEIC, RAW and video replaced, 20 credits', () => {
    const settings = readSettings({});
    expect(settings.apiKey).toBeNull();
    expect(settings.apiUrl).toBe('https://converter.studio/api');
    expect(settings.uploads).toBe('replace');
    expect(settings.rules).toEqual(['heic', 'raw', 'video']);
    expect(settings.maxCredits).toBe(20);
    expect(settings.keepOriginals).toBe(true);
    expect(settings.notify).toBe(true);
    expect(settings.timeoutMs).toBe(1_800_000);
  });

  it('takes the values as Directus casts them (lists, numbers, booleans)', () => {
    const settings = readSettings({
      CONVERTER_STUDIO_API_KEY: 'cvs_live_x',
      CONVERTER_STUDIO_UPLOADS: 'copy',
      CONVERTER_STUDIO_UPLOAD_RULES: ['heic', 'office', 'nonsense'],
      CONVERTER_STUDIO_MAX_CREDITS: 5,
      CONVERTER_STUDIO_KEEP_ORIGINALS: false,
      CONVERTER_STUDIO_NOTIFY: 'false',
      CONVERTER_STUDIO_FOLDER: 'D4C1F0E2-5B4A-4F0E-9C2D-1A2B3C4D5E6F',
      CONVERTER_STUDIO_CONCURRENCY: '99',
    });
    expect(settings.uploads).toBe('copy');
    expect(settings.rules).toEqual(['heic', 'office']);
    expect(settings.maxCredits).toBe(5);
    expect(settings.keepOriginals).toBe(false);
    expect(settings.notify).toBe(false);
    expect(settings.folder).toBe('d4c1f0e2-5b4a-4f0e-9c2d-1a2b3c4d5e6f');
    expect(settings.concurrency).toBe(8);
    expect(readSettings({ CONVERTER_STUDIO_UPLOAD_RULES: 'audio' }).rules).toEqual(['audio']);
    expect(readSettings({ CONVERTER_STUDIO_UPLOAD_RULES: '' }).rules).toEqual([
      'heic',
      'raw',
      'video',
    ]);
  });

  it('reads the key from a file (Docker secrets)', () => {
    const settings = readSettings({ CONVERTER_STUDIO_API_KEY_FILE: '/run/secrets/cs' }, (path) => {
      expect(path).toBe('/run/secrets/cs');
      return 'cvs_live_from_file\n';
    });
    expect(settings.apiKey).toBe('cvs_live_from_file');
    expect(
      readSettings({ CONVERTER_STUDIO_API_KEY_FILE: '/missing' }, () => {
        throw new Error('ENOENT');
      }).apiKey,
    ).toBeNull();
  });

  it('merges rule options, also when Directus split the JSON at its commas', () => {
    const json = '{"video":{"height":"720","quality":"small"},"heic":{"longSide":"1920"}}';
    for (const value of [json, json.split(','), JSON.parse(json)]) {
      const options = readSettings({ CONVERTER_STUDIO_RULE_OPTIONS: value }).ruleOptions;
      expect(options.video).toEqual({ height: '720', quality: 'small' });
      expect(options.heic).toEqual({ quality: 'high', longSide: '1920' });
      expect(options.audio).toEqual({ bitrate: '192' });
    }
    expect(readSettings({ CONVERTER_STUDIO_RULE_OPTIONS: '{broken' }).ruleOptions.video).toEqual({
      height: '1080',
      quality: 'balanced',
    });
  });

  it('finds the rule for a format among the rules that are on', () => {
    const settings = readSettings({ CONVERTER_STUDIO_UPLOAD_RULES: 'heic,video' });
    expect(ruleFor(settings, 'heic')).toBe('heic');
    expect(ruleFor(settings, 'mov')).toBe('video');
    expect(ruleFor(settings, 'cr2')).toBeNull();
    expect(ruleFor(settings, 'jpg')).toBeNull();
    expect(ruleFor(settings, 'webm')).toBeNull();
    expect(ruleFor(settings, null)).toBeNull();
  });
});
