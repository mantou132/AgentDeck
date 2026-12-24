import type { Doc } from '../../lib/markdown.server';
import { docStyle, renderDocContent } from './_doc';

@page({
  title: () => `${i18n.get('agentLoginTitle')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('agentLoginDesc'),
    'og:title': `${i18n.get('agentLoginTitle')} · AgentDeck`,
    'og:description': i18n.get('agentLoginDesc'),
  }),
})
@adoptedStyle(docStyle)
export default class AgentLoginPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => renderDocContent(this.data);
}
