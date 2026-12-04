// 模版按 `strings` 缓存，相同的 HTML 使用相同的 `strings`，水合时和预渲染的一致
const cache = new Map<string, TemplateStringsArray>();

/** 将服务端生成的 HTML 作为没有绑定的静态模版渲染 */
export function htmlTemplate(content: string) {
  let strings = cache.get(content);
  if (!strings) {
    strings = Object.assign([content], { raw: [content] });
    cache.set(content, strings);
  }
  return html(strings);
}
