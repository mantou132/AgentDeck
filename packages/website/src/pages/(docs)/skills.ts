import type { Doc } from '../../lib/markdown.server';
import { docStyle, renderDocContent } from './_doc';

@page({
  title: () => `${i18n.get('skillsTitle')} · AgentDeck`,
  meta: () => ({
    description: i18n.get('skillsDesc'),
    'og:title': `${i18n.get('skillsTitle')} · AgentDeck`,
    'og:description': i18n.get('skillsDesc'),
  }),
})
@adoptedStyle(docStyle)
export default class SkillsPage extends GemElement {
  @property data?: Doc;

  @template()
  #render = () => renderDocContent(this.data);
}
