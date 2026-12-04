import { htmlTemplate } from '../lib/html';
import type { Doc } from '../lib/markdown.server';

@page<{}, Doc>({
  title: () => `${i18n.get('skills')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('skillsDesc'),
    'og:title': `${i18n.get('skills')} · AgentDeck`,
    'og:description': i18n.get('skillsDesc'),
  }),
})
export default class SkillsPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => {
    const { data } = this;
    if (!data) return;
    return html`<app-doc-page current="skills" .content=${htmlTemplate(data.html)} .translated=${data.translated}></app-doc-page>`;
  };
}
