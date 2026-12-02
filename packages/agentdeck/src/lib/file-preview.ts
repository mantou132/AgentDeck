import { getBaseName } from 'src/lib/path';

export const MAX_CODE_BLOCK_LENGTH = 100_000;

export const isSmallTextFile = (text: string) => text.length <= MAX_CODE_BLOCK_LENGTH;

export const getCodeLang = (path: string) => getBaseName(path).split('.').pop()?.toLowerCase() || '';

const getExtension = (path: string) => {
  const name = getBaseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

const mimeTypes: Record<string, string> = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  weba: 'audio/webm',
};

export type MediaKind = 'audio' | 'video';

/** Share targets on Android filter by MIME type; unknown types fall back to the plugin's `application/octet-stream`. */
export const getMimeType = (path: string) => mimeTypes[getExtension(path)] || '';

export const getMediaKind = (path: string): MediaKind | undefined => {
  const mime = getMimeType(path);
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
};
