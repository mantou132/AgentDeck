import content from '../../../../PRIVACY_POLICY.md';

@page({
  title: () => `${i18n.get('privacy')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('privacyDesc'),
    'og:title': `${i18n.get('privacy')} · AgentDeck`,
    'og:description': i18n.get('privacyDesc'),
  }),
})
export default class PrivacyPage extends GemElement {
  @template()
  #render = () => html`<app-doc-page current="privacy" .content=${content}></app-doc-page>`;
}
