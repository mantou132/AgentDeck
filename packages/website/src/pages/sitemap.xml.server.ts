import { languages, localizePath } from '$gemkit/i18n';

const SITE_ORIGIN = 'https://agentdeck.xianqiao.wang';
const STATIC_PATHS = ['/', '/comparison', '/skills', '/cloud-setup', '/agent-login', '/extension', '/privacy'];

export function GET() {
  const urls = languages.flatMap((lang) =>
    STATIC_PATHS.map((pathname) => `${SITE_ORIGIN}${localizePath(lang, pathname)}`),
  );
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((loc) => `  <url><loc>${loc}</loc></url>`).join('\n')}
</urlset>
`;
  return new Response(xml, {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      'vercel-cdn-cache-control': 's-maxage=3600, stale-while-revalidate=86400',
    },
  });
}
