import type { Doc } from '../../lib/markdown.server';
import { docStyle, renderDocContent } from './_doc';

@page({
  title: () => `${i18n.get('cloudSetupTitle')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('cloudSetupDesc'),
    'og:title': `${i18n.get('cloudSetupTitle')} · AgentDeck`,
    'og:description': i18n.get('cloudSetupDesc'),
  }),
})
@adoptedStyle(docStyle)
export default class CloudSetupPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => renderDocContent(this.data);
}
