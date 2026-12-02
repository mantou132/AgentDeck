import content from '../../../../docs/comparison.md';

@page({
  title: () => `${i18n.get('comparison')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('comparisonDesc'),
    'og:title': `${i18n.get('comparison')} · AgentDeck`,
    'og:description': i18n.get('comparisonDesc'),
  }),
})
export default class ComparisonPage extends GemElement {
  @template()
  #render = () => html`<app-doc-page current="comparison" .content=${content}></app-doc-page>`;
}
