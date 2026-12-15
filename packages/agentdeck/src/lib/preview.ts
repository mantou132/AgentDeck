import { isTauri } from '@tauri-apps/api/core';
import { protocolUrl } from 'src/lib/js-protocol';

export const PREVIEW_SCHEME = 'agentdeck-preview';
export const PREVIEW_READY_MESSAGE = 'agentdeck-preview-ready';

/** Only the App registers the `agentdeck-preview` protocol serving host files. */
export const previewSupported = isTauri();

// Site roots by URL host; hosts are short ids since host paths are not valid hostnames.
// Edge-to-edge pages get their own host, whose HTML gets the safe area script.
const sites = new Map<string, { root: string; safeArea: boolean }>();
const hosts = new Map<string, string>();

export const isAbsoluteHostPath = (path: string) => /^(\/|[a-z]:[\\/])/i.test(path);

/** URL serving a host file; its directory is the site root, so a build's root-absolute URLs resolve inside it. */
export const toPreviewUrl = (file: string, safeArea = false) => {
  const normalized = file.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  const root = normalized.slice(0, slash);
  const key = `${safeArea}:${root}`;
  let host = hosts.get(key);
  if (!host) {
    host = `p${hosts.size}`;
    hosts.set(key, host);
    sites.set(host, { root, safeArea });
  }
  return protocolUrl(PREVIEW_SCHEME, host, `/${encodeURIComponent(normalized.slice(slash + 1))}`);
};

/** Host file a preview request asks for; undefined when outside its site root. */
export const resolvePreviewPath = (host: string, pathname: string) => {
  const site = sites.get(host);
  if (!site) return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return;
  }
  if (decoded.includes('\0')) return;
  const path = decoded.replace(/\\/g, '/');
  // Encoded slashes/backslashes survive URL normalization and could climb out of the root.
  if (path.split('/').includes('..')) return;
  return { path: `${site.root}${path.endsWith('/') ? `${path}index.html` : path}`, safeArea: site.safeArea };
};
