import type { ServerContext } from '@mantou/gemkit';
import { getPublicShareBaseUrl } from '../../lib/s3.server';

export const prerender = false;

export interface SharedAppMeta {
  name: string;
  description?: string;
  icon?: string;
  size?: number;
  createdAt?: number;
}

export interface SharedAppPageData {
  id: string;
  meta: SharedAppMeta | null;
  archiveUrl: string;
  previewUrl: string;
}

const VALID_ID = /^[a-z0-9]{6,32}$/;

export async function load({ params }: ServerContext<{ id: string }>): Promise<SharedAppPageData> {
  const id = params.id || '';
  const base = getPublicShareBaseUrl();
  const archiveUrl = `${base}/${id}/app.tar.gz`;
  const previewUrl = `https://a-${id}.xianqiao.wang/`;

  if (!VALID_ID.test(id)) {
    return { id, meta: null, archiveUrl, previewUrl };
  }

  try {
    const res = await fetch(`${base}/${id}/meta.json`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { id, meta: null, archiveUrl, previewUrl };
    }
    const raw = (await res.json()) as Partial<SharedAppMeta>;
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) {
      return { id, meta: null, archiveUrl, previewUrl };
    }
    return {
      id,
      meta: {
        name: raw.name.trim().slice(0, 100),
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 300) : undefined,
        icon: typeof raw.icon === 'string' ? raw.icon.slice(0, 200_000) : undefined,
        size: typeof raw.size === 'number' ? raw.size : undefined,
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : undefined,
      },
      archiveUrl,
      previewUrl,
    };
  } catch {
    return { id, meta: null, archiveUrl, previewUrl };
  }
}
