import { pluginGemkit } from '@mantou/gemkit/plugin';
import { defineConfig } from '@rsbuild/core';
import { marked } from 'marked';

const renderMarkdown = (source: string) =>
  marked
    .parse(source, { async: false, gfm: true })
    .replaceAll('<table>', '<div class="table-wrap"><table>')
    .replaceAll('</table>', '</table></div>');

const escapeTemplate = (str: string) => str.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');

export default defineConfig({
  plugins: [
    pluginGemkit({ title: 'AgentDeck' }),
    {
      name: 'markdown-html',
      setup(api) {
        api.transform({ test: /\.md$/ }, ({ code }: { code: string }) => {
          const rendered = escapeTemplate(renderMarkdown(code));
          return {
            code: `export default (html) => html\`${rendered}\`;`,
          };
        });
      },
    },
  ],
});
