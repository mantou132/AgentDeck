import { Stack } from '@mantou/tap-ui/elements/stack';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { DISPLAY_SKILLS, langNames, WORKFLOW_SKILLS } from 'src/config';
import { renderSkillItem, skillItemStyle } from 'src/elements/display-skills-settings';
import { i18n } from 'src/i18n';
import { openFileViewer } from 'src/navigation';
import { agentdeckStore, hostHome, hostMemoryPath, isSkillEnabled, isSkillRestricted } from 'src/state/store';
import { sheetCellGroupStyle, sheetPageStyle } from 'src/styles/theme';

/** Content of the settings page's "More settings" sheet, one cell group per section. */
@customElement('deck-more-settings')
@adoptedStyle(blockContainer)
@adoptedStyle(sheetPageStyle)
@adoptedStyle(sheetCellGroupStyle)
@adoptedStyle(skillItemStyle)
@connectStore(agentdeckStore)
export class DeckMoreSettingsElement extends GemElement {
  #state = createState({ version: '' });

  @mounted()
  #readVersion = async () => {
    if (isTauri()) this.#state({ version: await getVersion() });
  };

  #openLanguage = () => {
    Stack.getClosestStack(this)?.push({
      content: html`<deck-language-settings></deck-language-settings>`,
    });
  };

  #openDisplaySkills = () => {
    Stack.getClosestStack(this)?.push({
      content: html`<deck-display-skills-settings></deck-display-skills-settings>`,
    });
  };

  #openChangelog = () => {
    Stack.getClosestStack(this)?.push({
      content: html`<deck-changelog></deck-changelog>`,
    });
  };

  #openMemory = () => {
    const path = hostMemoryPath();
    if (!path) return;
    openFileViewer(path, hostHome() || '', undefined, Stack.getClosestStack(this), i18n.get('settings.memoryEmpty'));
  };

  @template()
  #render = () => {
    const memoryPath = agentdeckStore.connection === 'connected' ? hostMemoryPath() : undefined;
    return html`
      <tap-page>
        <tap-navbar slot="header" title=${i18n.get('settings.moreSettings')}></tap-navbar>
        <div class="page-content">
          <tap-cell-group
            heading=${i18n.get('settings.workflowSkillsTitle')}
            footer=${i18n.get('settings.workflowSkillsDesc')}
            .items=${[
              ...WORKFLOW_SKILLS.map(renderSkillItem),
              {
                label: html`
                  <div>${i18n.get('settings.displaySkillsTitle')}</div>
                  <div class="description">
                    ${i18n.get('settings.skillsDesc')}
                  </div>
                `,
                extra: `${DISPLAY_SKILLS.filter((skill) => !isSkillRestricted(skill) && isSkillEnabled(skill)).length}/${DISPLAY_SKILLS.length}`,
                onClick: this.#openDisplaySkills,
              },
            ]}
          ></tap-cell-group>
          <tap-cell-group
            v-if=${Boolean(memoryPath)}
            footer=${i18n.get('settings.memoryDesc')}
            .items=${[
              {
                label: i18n.get('settings.memory'),
                onClick: this.#openMemory,
              },
            ]}
          ></tap-cell-group>
          <tap-cell-group
            footer=${i18n.get('settings.languageDesc')}
            .items=${[
              {
                label: i18n.get('settings.language'),
                extra: agentdeckStore.language
                  ? langNames[agentdeckStore.language]
                  : i18n.get('settings.languageSystem'),
                onClick: this.#openLanguage,
              },
            ]}
          ></tap-cell-group>
          <tap-cell-group
            .items=${[
              {
                label: i18n.get('settings.changelog'),
                extra: this.#state.version,
                onClick: this.#openChangelog,
              },
            ]}
          ></tap-cell-group>
        </div>
      </tap-page>
    `;
  };
}
