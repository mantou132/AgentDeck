import { randomBytes } from 'node:crypto';
import type { ServerLoadContext } from '@mantou/gemkit';
import { getPublicShareBaseUrl, getS3Config, signS3PutUrl } from '../../lib/s3.server';

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const SHARE_ORIGIN = 'https://agentdeck.xianqiao.wang';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST({ request }: ServerLoadContext) {
  const config = getS3Config();
  if (!config) {
    return json({ error: 'Share storage is not configured' }, 503);
  }

  let payload: { name?: unknown; size?: unknown };
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const size = typeof payload.size === 'number' ? payload.size : 0;

  if (!name || name.length > 100) {
    return json({ error: 'Invalid app name' }, 400);
  }
  if (!Number.isFinite(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
    return json({ error: 'Archive size exceeds 20 MiB limit' }, 400);
  }

  const id = randomBytes(6).toString('base64url');
  const uploadUrl = signS3PutUrl(config, `${id}/app.tar.gz`, 300);
  const metaUploadUrl = signS3PutUrl(config, `${id}/meta.json`, 300);
  const iconUploadUrl = signS3PutUrl(config, `${id}/icon.png`, 300);
  const publicBase = getPublicShareBaseUrl();

  return json({
    id,
    shareUrl: `${SHARE_ORIGIN}/a/${id}`,
    uploadUrl,
    metaUploadUrl,
    iconUploadUrl,
    iconUrl: `${publicBase}/${id}/icon.png`,
    archiveUrl: `${publicBase}/${id}/app.tar.gz`,
  });
}
