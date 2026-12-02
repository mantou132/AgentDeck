import content from '../../../../docs/cloud-setup.md';

@page({
  title: () => `${i18n.get('cloudSetup')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('cloudSetupDesc'),
    'og:title': `${i18n.get('cloudSetup')} · AgentDeck`,
    'og:description': i18n.get('cloudSetupDesc'),
  }),
})
export default class CloudSetupPage extends GemElement {
  @template()
  #render = () => html`<app-doc-page current="cloud-setup" .content=${content}></app-doc-page>`;
}
