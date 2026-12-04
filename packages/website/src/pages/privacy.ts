import { htmlTemplate } from '../lib/html';
import type { Doc } from '../lib/markdown.server';

@page<{}, Doc>({
  title: () => `${i18n.get('privacy')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('privacyDesc'),
    'og:title': `${i18n.get('privacy')} · AgentDeck`,
    'og:description': i18n.get('privacyDesc'),
  }),
})
export default class PrivacyPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () =>
    html`<app-doc-page current="privacy" .content=${htmlTemplate(this.data!.html)} .translated=${this.data!.translated}></app-doc-page>`;
}
