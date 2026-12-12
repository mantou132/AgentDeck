import type { Emitter } from '@mantou/gem/lib/decorators';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Stack } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { blockContainer } from '@mantou/tap-ui/lib/styles';
import { i18n } from 'src/i18n';
import { hapticSelection } from 'src/lib/haptics';
import { saveSettings } from 'src/state/app';
import { isSplitView } from 'src/state/layout';
import { agentdeckStore, hostAgents } from 'src/state/store';
import { icons } from 'src/styles/icons';
import { agentDeckTheme, sheetCellGroupStyle, sheetPageStyle } from 'src/styles/theme';

const style = css`
  .host {
    display: flex;
    min-width: 0;
    align-items: baseline;
    gap: 8px;
  }
  .host-name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .host-id {
    flex-shrink: 0;
    color: ${agentDeckTheme.describeColor};
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeSm};
  }
`;

/** Sheet for switching the connected host (top group) and its agent (bottom group). */
@customElement('deck-connection-picker')
@adoptedStyle(blockContainer)
@adoptedStyle(sheetPageStyle)
@adoptedStyle(sheetCellGroupStyle)
@adoptedStyle(style)
@connectStore(agentdeckStore)
export class DeckConnectionPickerElement extends GemElement {
  @emitter pick: Emitter;

  /** Snapshot for this sheet's lifetime: connecting moves the picked host to the front of `pairingHistory`, which must not make the list jump under the finger. */
  #hosts = agentdeckStore.pairingHistory;

  #apply = (relayId: string, agent: string, relayUrl: string) => {
    hapticSelection();
    try {
      saveSettings({ relayId, agent, relayUrl });
      // The content side still shows a page of the previous host or agent; switching only closes it, never the session.
      if (isSplitView()) Stack.pop({ keep: 1, animated: false });
      this.pick();
    } catch (error) {
      Toast.open('error', error instanceof Error ? error.message : i18n.get('settings.saveFailed'));
    }
  };

  /** Switching host also restores the agent last used there; unknown ones fall back to the host's first. */
  #pickHost = (relayId: string, relayUrl = '') => {
    const agents = hostAgents(relayId);
    const remembered = agentdeckStore.pairingHistory.find((item) => item.relayId === relayId)?.agent;
    const agent = agents.find((item) => item.id === remembered)?.id ?? agents[0].id;
    this.#apply(relayId, agent, relayUrl);
  };

  #pickAgent = (agent: string) => {
    const { relayId, relayUrl } = agentdeckStore.settings;
    this.#apply(relayId, agent, relayUrl || '');
  };

  @template()
  #render = () => {
    const { settings } = agentdeckStore;
    const agents = hostAgents();
    const hosts = this.#hosts;

    return html`
      <tap-page>
        <tap-navbar slot="header" title=${i18n.get('connectionPicker.title')}></tap-navbar>
        <div class="page-content">
          <tap-cell-group
            class="choices"
            heading=${i18n.get('connectionPicker.host')}
            aria-label=${i18n.get('connectionPicker.host')}
            footer=${hosts.length ? undefined : i18n.get('connectionPicker.emptyHost')}
            .items=${hosts.map((host) => {
              const checked = host.relayId === settings.relayId;
              return {
                label: html`
                  <div class="host">
                    <span class="host-name">${host.hostname || i18n.get('settings.unknownHost')}</span>
                    <span class="host-id">…${host.relayId.slice(-4)}</span>
                  </div>
                `,
                action: false,
                extra: checked ? html`<tap-use class="check" .element=${icons.check}></tap-use>` : undefined,
                onClick: () => !checked && this.#pickHost(host.relayId, host.relayUrl),
              };
            })}
          ></tap-cell-group>
          <tap-cell-group
            v-if=${hosts.length > 0}
            class="choices"
            heading=${i18n.get('connectionPicker.agent')}
            aria-label=${i18n.get('connectionPicker.agent')}
            .items=${agents.map((agent) => {
              const checked = agent.id === settings.agent;
              return {
                label: agent.name,
                action: false,
                extra: checked ? html`<tap-use class="check" .element=${icons.check}></tap-use>` : undefined,
                onClick: () => !checked && this.#pickAgent(agent.id),
              };
            })}
          ></tap-cell-group>
        </div>
      </tap-page>
    `;
  };
}

export const openConnectionPicker = () => {
  const result = Sheet.open({
    maskClosable: true,
    hasStack: true,
    snap: !isSplitView(),
    body: html`<deck-connection-picker @pick=${() => result.sheet.close(null)}></deck-connection-picker>`,
  });
  return result;
};
