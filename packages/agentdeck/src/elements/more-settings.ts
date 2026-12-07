import type { Emitter } from '@mantou/gem';
import { ActionSheet } from '@mantou/tap-ui/elements/action-sheet';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { share } from '@vnidrop/tauri-plugin-share';
import { DISPLAY_SKILLS, langNames, WORKFLOW_SKILLS } from 'src/config';
import { renderSkillItem, skillItemStyle } from 'src/elements/display-skills-settings';
import { i18n } from 'src/i18n';
import { isAndroidApp } from 'src/lib/platform';
import { openSession } from 'src/navigation';
import {
  canEditSavedApp,
  createSavedAppEditSession,
  openSavedApp,
  pinSavedApp,
  removeSavedApp,
  type SavedApp,
  savedAppIconUrl,
  savedAppsStore,
  shareSavedApp,
} from 'src/state/saved-apps';
import { agentdeckStore, isSkillEnabled, isSkillRestricted } from 'src/state/store';
import { sheetCellGroupStyle, sheetPageStyle } from 'src/styles/theme';

const style = css`
  .app {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .app img {
    width: 2rem;
    height: 2rem;
    border-radius: 22%;
  }
`;

/** Content of the settings page's "More settings" sheet, one cell group per section. */
@customElement('deck-more-settings')
@adoptedStyle(blockContainer)
@adoptedStyle(sheetPageStyle)
@adoptedStyle(sheetCellGroupStyle)
@adoptedStyle(skillItemStyle)
@adoptedStyle(style)
@connectStore(agentdeckStore)
@connectStore(savedAppsStore)
export class DeckMoreSettingsElement extends GemElement {
  @emitter close: Emitter;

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

  #manageApp = async (app: SavedApp) => {
    const { id, name } = app;
    const editable = canEditSavedApp(app);
    const action = await ActionSheet.open({
      title: name,
      actions: [
        { label: i18n.get('app.open'), value: 'open' },
        { label: i18n.get('app.share'), value: 'share' },
        ...(editable ? [{ label: i18n.get('app.edit'), value: 'edit' }] : []),
        ...(isAndroidApp ? [{ label: i18n.get('app.pin'), value: 'pin' }] : []),
        { label: i18n.get('app.remove'), value: 'remove', danger: true },
      ],
      cancelText: i18n.get('global.cancel'),
    });
    try {
      if (action?.value === 'open') await openSavedApp(id);
      if (action?.value === 'share') {
        Toast.open('info', i18n.get('app.sharing'));
        const url = await shareSavedApp(app);
        await (navigator.canShare?.() ? navigator.share : share)({
          title: app.name,
          text: app.description,
          url,
        });
      }
      if (action?.value === 'edit' && editable) {
        const sessionId = createSavedAppEditSession(app.source);
        if (sessionId) {
          this.close(null);
          openSession(sessionId, { replace: true, keep: 1 });
        }
      }
      if (action?.value === 'pin') await pinSavedApp({ id, name });
      if (action?.value === 'remove') await removeSavedApp(id);
    } catch (error) {
      Toast.open('error', error instanceof Error ? error.message : String(error));
    }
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

  @template()
  #render = () => html`
    <tap-page>
      <tap-navbar slot="header" title=${i18n.get('settings.moreSettings')}></tap-navbar>
      <div class="page-content">
        <tap-cell-group
          v-if=${savedAppsStore.apps.length > 0}
          heading=${i18n.get('settings.savedAppsTitle')}
          footer=${i18n.get(isAndroidApp ? 'settings.savedAppsDesc' : 'settings.savedAppsWidgetDesc')}
          .items=${savedAppsStore.apps.map((app) => ({
            label: html`<div class="app"><img alt="" src=${savedAppIconUrl(app.id)} /><span>${app.name}</span></div>`,
            onClick: () => this.#manageApp(app),
          }))}
        ></tap-cell-group>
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
          footer=${i18n.get('settings.languageDesc')}
          .items=${[
            {
              label: i18n.get('settings.language'),
              extra: agentdeckStore.language ? langNames[agentdeckStore.language] : i18n.get('settings.languageSystem'),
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
}
