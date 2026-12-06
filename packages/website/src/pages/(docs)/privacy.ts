import type { Doc } from '../../lib/markdown.server';
import { docStyle, renderDocContent } from './_doc';

@page({
  title: () => `${i18n.get('privacy')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('privacyDesc'),
    'og:title': `${i18n.get('privacy')} · AgentDeck`,
    'og:description': i18n.get('privacyDesc'),
  }),
})
@adoptedStyle(docStyle)
export default class PrivacyPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => renderDocContent(this.data);
}
