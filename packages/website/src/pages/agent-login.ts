import { htmlTemplate } from '../lib/html';
import type { Doc } from '../lib/markdown.server';

@page<{}, Doc>({
  title: () => `${i18n.get('agentLogin')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('agentLoginDesc'),
    'og:title': `${i18n.get('agentLogin')} · AgentDeck`,
    'og:description': i18n.get('agentLoginDesc'),
  }),
})
export default class AgentLoginPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () =>
    html`<app-doc-page current="agent-login" .content=${htmlTemplate(this.data!.html)} .translated=${this.data!.translated}></app-doc-page>`;
}
