import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { DISPLAY_SKILLS, SKILL_REQUIRES } from 'src/config';
import { i18n, type LocaleKey } from 'src/i18n';
import { setSkillEnabled } from 'src/state/app';
import { agentdeckStore, isSkillEnabled, isSkillRestricted } from 'src/state/store';
import { agentDeckTheme, sheetCellGroupStyle, sheetPageStyle } from 'src/styles/theme';

export const skillItemStyle = css`
  .description {
    color: ${agentDeckTheme.describeColor};
    font-size: ${agentDeckTheme.fontSizeSm};
  }
`;

export const renderSkillItem = (skill: string) => {
  const required = SKILL_REQUIRES[skill];
  // The toggle is kept for hosts that offer it.
  const restricted = isSkillRestricted(skill);
  return {
    label: html`
      <div>${i18n.get(`skill.${skill}` as LocaleKey)}</div>
      <div class="description">
        ${restricted ? i18n.get('settings.skillRestricted') : i18n.get(`skill.${skill}Desc` as LocaleKey)}
      </div>
    `,
    action: false,
    // Not the group's own switch rows, which cannot be disabled while the required skill is off.
    extra: html`
      <tap-switch
        aria-label=${i18n.get(`skill.${skill}` as LocaleKey)}
        ?checked=${!restricted && isSkillEnabled(skill)}
        ?disabled=${restricted || (!!required && !isSkillEnabled(required))}
        @change=${(event: CustomEvent<boolean>) => setSkillEnabled(skill, event.detail)}
      ></tap-switch>
    `,
  };
};

/** Display skills toggle page in More settings sheet. */
@customElement('deck-display-skills-settings')
@adoptedStyle(blockContainer)
@adoptedStyle(sheetPageStyle)
@adoptedStyle(sheetCellGroupStyle)
@adoptedStyle(skillItemStyle)
@connectStore(agentdeckStore)
export class DeckDisplaySkillsSettingsElement extends GemElement {
  @template()
  #render = () => html`
    <tap-page>
      <tap-navbar slot="header" title=${i18n.get('settings.displaySkillsTitle')} back default-back></tap-navbar>
      <div class="page-content">
        <tap-cell-group
          aria-label=${i18n.get('settings.displaySkillsTitle')}
          .items=${DISPLAY_SKILLS.map(renderSkillItem)}
        ></tap-cell-group>
      </div>
    </tap-page>
  `;
}
