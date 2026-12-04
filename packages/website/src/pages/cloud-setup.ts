import { htmlTemplate } from '../lib/html';
import type { Doc } from '../lib/markdown.server';

@page<{}, Doc>({
  title: () => `${i18n.get('cloudSetup')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('cloudSetupDesc'),
    'og:title': `${i18n.get('cloudSetup')} · AgentDeck`,
    'og:description': i18n.get('cloudSetupDesc'),
  }),
})
export default class CloudSetupPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () =>
    html`<app-doc-page current="cloud-setup" .content=${htmlTemplate(this.data!.html)} .translated=${this.data!.translated}></app-doc-page>`;
}
