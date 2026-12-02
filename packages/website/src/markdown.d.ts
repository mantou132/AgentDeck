declare module '*.md' {
  import type { html, TemplateResult } from '@mantou/gem';

  const render: (tag: typeof html) => TemplateResult;
  export default render;
}
