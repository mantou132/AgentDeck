import type { Doc } from '../../lib/markdown.server';
import { docStyle, renderDocContent } from './_doc';

@page({
  title: () => `${i18n.get('comparisonTitle')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('comparisonDesc'),
    'og:title': `${i18n.get('comparisonTitle')} · AgentDeck`,
    'og:description': i18n.get('comparisonDesc'),
  }),
})
@adoptedStyle(docStyle)
export default class ComparisonPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => renderDocContent(this.data);
}
