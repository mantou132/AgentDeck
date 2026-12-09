import type { ServerContext } from '@mantou/gemkit';
import { redirect } from '@mantou/gemkit';

import { extensionStoreUrl } from '../lib/extension-store';

export const prerender = false;

/** Send browsers straight to their extension store; the page below is the
 * fallback when the user agent is unknown or unsupported. */
export const load = ({ request }: ServerContext) => {
  const url = extensionStoreUrl(request.headers.get('user-agent') || '');
  if (url) redirect(302, url);
};
