import type { AppServerModule } from '@mantou/gemkit';
import { redirect } from '@mantou/gemkit';

export const handle: NonNullable<AppServerModule['handle']> = ({ url, path }, resolve) => {
  // `/app` 是独立的客户端 SPA，不区分语言前缀
  if (path === '/app' && url.pathname !== '/app' && url.pathname !== '/app/') {
    return new Response(null, { status: 301, headers: { location: `/app${url.search}` } });
  }
  // `docs/` 中的相对链接以 `.md` 结尾（便于在 GitHub 阅读），官网页面没有扩展名
  if (url.pathname.endsWith('.md')) redirect(301, path.slice(0, -'.md'.length));
  return resolve();
};
