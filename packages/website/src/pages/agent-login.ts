import content from '../../../../docs/agent-login.md';

@page({
  title: () => `${i18n.get('agentLogin')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('agentLoginDesc'),
    'og:title': `${i18n.get('agentLogin')} · AgentDeck`,
    'og:description': i18n.get('agentLoginDesc'),
  }),
})
export default class AgentLoginPage extends GemElement {
  @template()
  #render = () => html`<app-doc-page current="agent-login" .content=${content}></app-doc-page>`;
}
