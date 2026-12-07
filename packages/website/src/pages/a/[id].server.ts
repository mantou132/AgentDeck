import type { ServerLoadContext } from '@mantou/gemkit';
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
}

const VALID_ID = /^[A-Za-z0-9_-]{6,32}$/;

export async function load({ params }: ServerLoadContext<{ id: string }>): Promise<SharedAppPageData> {
  const id = params.id || '';
  const base = getPublicShareBaseUrl();
  const archiveUrl = `${base}/${id}/app.tar.gz`;

  if (!VALID_ID.test(id)) {
    return { id, meta: null, archiveUrl };
  }

  try {
    const res = await fetch(`${base}/${id}/meta.json`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { id, meta: null, archiveUrl };
    }
    const raw = (await res.json()) as Partial<SharedAppMeta>;
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) {
      return { id, meta: null, archiveUrl };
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
    };
  } catch {
    return { id, meta: null, archiveUrl };
  }
}
