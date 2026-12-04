import fs from 'node:fs/promises';
import path from 'node:path';
import { marked } from 'marked';
import { defaultLanguage, i18n } from '$gemkit/i18n';

const TRANSLATE_URL = 'https://translate.709922234.workers.dev';

// 同一个文档只翻译一次，开发时也不会每次请求都翻译
const cache = new Map<string, Promise<string>>();

/** 文档只有英文，其他语言机器翻译，失败时显示英文 */
function translate(md: string, lang: string): Promise<string> {
  const key = `${lang}:${md}`;
  let result = cache.get(key);
  if (!result) {
    result = fetch(TRANSLATE_URL, {
      method: 'POST',
      body: JSON.stringify({ text: md, sourceLang: defaultLanguage, targetLang: lang }),
      signal: AbortSignal.timeout(60_000),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`translate: ${res.status} ${res.statusText}`);
        return (await res.json()).content as string;
      })
      .catch((err) => {
        console.error(err);
        // 下次重试
        cache.delete(key);
        return md;
      });
    cache.set(key, result);
  }
  return result;
}

const renderMarkdown = (source: string) =>
  marked
    .parse(source, { async: false, gfm: true })
    .replaceAll('<table>', '<div class="table-wrap"><table>')
    .replaceAll('</table>', '</table></div>');

export interface Doc {
  html: string;
  /** 不是英文原文，是机器翻译的 */
  translated: boolean;
}

/** `file` 是 Markdown 文件，相对于项目目录 */
export async function renderDoc(file: string): Promise<Doc> {
  const lang = i18n.currentLanguage;
  const source = await fs.readFile(path.resolve(file), 'utf8');
  if (lang === defaultLanguage) return { html: renderMarkdown(source), translated: false };
  const content = await translate(source, lang);
  return { html: renderMarkdown(content), translated: content !== source };
}
