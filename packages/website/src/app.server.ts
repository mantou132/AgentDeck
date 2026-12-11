import type { AppServerModule } from '@mantou/gemkit';
import { redirect } from '@mantou/gemkit';

/** `docs/` 中的相对链接以 `.md` 结尾（便于在 GitHub 阅读），官网页面没有扩展名 */
export const handle: NonNullable<AppServerModule['handle']> = ({ url, path }, resolve) => {
  if (url.pathname.endsWith('.md')) redirect(301, path.slice(0, -'.md'.length));
  return resolve();
};
