import { htmlTemplate } from '../lib/html';
import type { Doc } from '../lib/markdown.server';

@page<{}, Doc>({
  title: () => `${i18n.get('comparison')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('comparisonDesc'),
    'og:title': `${i18n.get('comparison')} · AgentDeck`,
    'og:description': i18n.get('comparisonDesc'),
  }),
})
export default class ComparisonPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () =>
    html`<app-doc-page current="comparison" .content=${htmlTemplate(this.data!.html)} .translated=${this.data!.translated}></app-doc-page>`;
}
